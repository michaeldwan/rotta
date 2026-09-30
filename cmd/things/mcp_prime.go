package main

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/michaeldwan/things/internal/config"
	"github.com/michaeldwan/things/internal/web"
	"github.com/michaeldwan/things/prime"
)

// Prime over MCP: the server/discover instructions, the procedures a human
// starts as prompts, and a prime tool an agent loads any topic with. Each
// renders for the MCP surface and for the harness the request's clientInfo
// names, with values from the server's config.json.

// mcpHarness is the harness a topic renders for, read from the client's
// clientInfo name, which is the harness's name in prime.Harnesses: Claude Code
// sends "claude-code" and pi sends "pi". Any other client renders with no
// harness fragment.
func mcpHarness(client *mcp.Implementation) string {
	if client != nil && slices.Contains(prime.Harnesses, client.Name) {
		return client.Name
	}
	return ""
}

// renderMCPTopic renders topic for the MCP surface and client's harness. The
// config is read on each call, as each CLI invocation reads it, and only for a
// topic that renders values from it.
func renderMCPTopic(configPath, topic string, client *mcp.Implementation) (string, error) {
	if err := validateTopic(topic, prime.Topics); err != nil {
		return "", err
	}
	harness := mcpHarness(client)
	resolved := config.Resolved{}
	if topicRendersConfig(topic) {
		var err error
		if resolved, err = loadPrimeConfig(configPath, harness); err != nil {
			return "", err
		}
	}
	return renderTopic(topic, harness, resolved)
}

// mcpInstructions is what server/discover's instructions carry for a request
// from client to project p, rendered for client's harness.
func mcpInstructions(p web.Project, client *mcp.Implementation) (string, error) {
	return renderMCPInstructions(mcpHarness(client), mcpPrimeContext{Owner: p.Owner, Project: p.Name, Agent: mcpActor(client)})
}

// addMCPInstructions fills the instructions for the requesting client: in the
// server/discover result for a 2026-07-28 client, marked private since they
// name that client, and in the initialize result for a 2025-11-25 one, whose
// clientInfo is in the initialize params. go-sdk takes instructions from
// ServerOptions, which is fixed before the request is read, so they are set
// on the result instead.
func addMCPInstructions(p web.Project) mcp.Middleware {
	return func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			res, err := next(ctx, method, req)
			if err != nil {
				return res, err
			}
			switch res := res.(type) {
			case *mcp.DiscoverResult:
				dreq, ok := req.(*mcp.ServerRequest[*mcp.DiscoverParams])
				if !ok {
					return res, nil
				}
				if res.Instructions, err = mcpInstructions(p, dreq.ClientInfo()); err != nil {
					return nil, err
				}
				res.CacheScope = "private"
				return res, nil
			case *mcp.InitializeResult:
				params, ok := req.GetParams().(*mcp.InitializeParams)
				if !ok {
					return res, nil
				}
				if res.Instructions, err = mcpInstructions(p, params.ClientInfo); err != nil {
					return nil, err
				}
				return res, nil
			default:
				return res, nil
			}
		}
	}
}

// mcpPrompt is one procedure a human starts, served as an MCP prompt that
// returns its topic rendered for the caller.
type mcpPrompt struct {
	name        string // the prompt's name, which Claude Code shows as /mcp__things__<name>
	topic       string
	description string
	arguments   []*mcp.PromptArgument
	// given renders the prompt's arguments as text appended to the topic; nil
	// for a prompt that takes none.
	given func(args map[string]string) (string, error)
}

var mcpPrompts = []mcpPrompt{
	{
		name:        "execute",
		topic:       "executing",
		description: "Drive filed plans or tasks to done: claim ready work in dependency order, have each task built, close and commit it, then verify goals. Given plans stay open for your review.",
		arguments: []*mcp.PromptArgument{{
			Name:        "ids",
			Description: "The plan or task ids to execute. Separate several with commas.",
			Required:    true,
		}},
		given: givenIDs,
	},
	{
		name:        "planning",
		topic:       "planning",
		description: "Plan the work under discussion with you: agree on its shape, then file it as a reviewed plan.",
	},
	{
		name:        "triage",
		topic:       "triage",
		description: "Go through the project's backlog with you: what's open, blocked, stale or unplanned, and what to do with it.",
	},
}

// givenIDs renders execute's ids argument. Claude Code splits a slash
// command's text on whitespace into positional arguments, so a second id
// typed after a space never reaches the server; commas keep several in the
// one argument.
func givenIDs(args map[string]string) (string, error) {
	ids := strings.FieldsFunc(args["ids"], func(r rune) bool { return r == ',' || r == ' ' || r == '\t' || r == '\n' })
	if len(ids) == 0 {
		return "", fmt.Errorf("execute needs the ids of the plans or tasks to execute")
	}
	return "\n## Given ids\n\n" + strings.Join(ids, "\n") + "\n", nil
}

// addMCPPrompts adds the procedure prompts to s.
func addMCPPrompts(s *mcp.Server, configPath string) {
	for _, p := range mcpPrompts {
		s.AddPrompt(&mcp.Prompt{
			Name:        p.name,
			Description: p.description,
			Arguments:   p.arguments,
		}, func(ctx context.Context, req *mcp.GetPromptRequest) (*mcp.GetPromptResult, error) {
			text, err := renderMCPTopic(configPath, p.topic, req.ClientInfo())
			if err != nil {
				return nil, err
			}
			if p.given != nil {
				given, err := p.given(req.Params.Arguments)
				if err != nil {
					return nil, err
				}
				text += given
			}
			return &mcp.GetPromptResult{
				Description: p.description,
				Messages:    []*mcp.PromptMessage{{Role: "user", Content: &mcp.TextContent{Text: text}}},
			}, nil
		})
	}
}

// primeToolDescription describes the prime tool. The agent command tools take
// theirs from the published command schemas; prime returns prose, not JSON
// Lines, so it has no command schema.
var primeToolDescription = "Return a procedure topic, rendered for this server and your harness: " +
	strings.Join(prime.Topics, ", ") + "."

func primeToolInput() map[string]any {
	return argsInput("prime", map[string]any{
		"topic": stringArg("The procedure topic to load: one of " + strings.Join(prime.Topics, ", ") + "."),
	}, "topic")
}

// addPrimeTool adds the prime tool to s. An unknown topic is a tool error
// that names the known ones, as the CLI's is.
//
// Unlike the command tools, prime has no output schema and returns text only:
// its result is a procedure written as Markdown, and a client that finds
// structuredContent hands the model that instead of the text, which would turn
// the procedure into one JSON-escaped string.
func addPrimeTool(s *mcp.Server, configPath string) {
	input := primeToolInput()
	s.AddTool(&mcp.Tool{
		Name:        "prime",
		Title:       "Load a procedure",
		Description: primeToolDescription,
		InputSchema: input,
		Annotations: readOnly(),
	}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		text, err := callPrime(configPath, req.ClientInfo(), req.Params.Arguments)
		if err != nil {
			return toolError(nil, err), nil
		}
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: text}}}, nil
	})
}

// callPrime runs one prime tool call: the topic its arguments name.
func callPrime(configPath string, client *mcp.Implementation, raw []byte) (string, error) {
	if len(raw) == 0 {
		raw = []byte(`{}`)
	}
	if err := (mcpTool{name: "prime", input: primeToolInput()}).validate(raw); err != nil {
		return "", err
	}
	var topic string
	if _, err := parseToolArgs(raw, argField{"topic", &topic}); err != nil {
		return "", err
	}
	return renderMCPTopic(configPath, topic, client)
}
