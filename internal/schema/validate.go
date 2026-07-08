package schema

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
	"golang.org/x/text/language"
	"golang.org/x/text/message"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

// printer renders an ErrorKind's LocalizedString in English — the schemas
// carry no i18n today, so a fixed locale is the right default rather than
// threading one through every call site.
var printer = message.NewPrinter(language.English)

var (
	compiledMu    sync.Mutex
	compiledCache = map[string]*jsonschema.Schema{}
)

// compiled returns cmd's input schema compiled by jsonschema/v6, building and
// caching it on first use. The command schemas and compiled validators are
// static for the process lifetime.
func compiled(cmd string) (*jsonschema.Schema, error) {
	c, ok := For(cmd)
	if !ok {
		return nil, fmt.Errorf("schema: no command %q", cmd)
	}
	if c.Input == nil {
		return nil, fmt.Errorf("schema: command %q has no input schema", cmd)
	}
	return compiledInput(cmd, c.Input)
}

func compiledInput(cacheKey string, input map[string]any) (*jsonschema.Schema, error) {
	compiledMu.Lock()
	defer compiledMu.Unlock()
	if sch, ok := compiledCache[cacheKey]; ok {
		return sch, nil
	}
	id, _ := input["$id"].(string)
	if id == "" {
		id = "https://things.dev/schema/" + strings.ReplaceAll(cacheKey, ":", "/") + ".json"
	}
	docMap := make(map[string]any, len(input)+2)
	maps.Copy(docMap, input)
	docMap["$schema"] = Dialect
	docMap["$id"] = id
	b, err := json.Marshal(docMap)
	if err != nil {
		return nil, err
	}
	var doc any
	if err := json.Unmarshal(b, &doc); err != nil {
		return nil, err
	}
	comp := jsonschema.NewCompiler()
	if err := comp.AddResource(id, doc); err != nil {
		return nil, err
	}
	sch, err := comp.Compile(id)
	if err != nil {
		return nil, err
	}
	compiledCache[cacheKey] = sch
	return sch, nil
}

// ValidateRaw checks one caller-supplied JSON payload against cmd's published
// input schema before typed decoding can erase intent (for example explicit
// nulls that decode into nil pointers or zero values). It is the reusable raw
// wire-validation seam for mutation commands; callers that need command-specific
// normalization still do that after this check and typed decode.
func ValidateRaw(cmd string, raw []byte) error {
	var inst any
	if err := json.Unmarshal(raw, &inst); err != nil {
		return &thingserr.InvalidJSONError{Detail: err.Error()}
	}
	if cmd == "apply" {
		if b := applyBranchSchema(inst); b.found {
			return validateInstanceWithSchema(b.cacheKey, b.branch, inst)
		} else if b.opPresent {
			return &thingserr.ValidationError{
				Field:   "op",
				Message: fmt.Sprintf("unknown op %q (must be new, update, link, unlink, or delete)", b.op),
			}
		}
	}
	return validateInstance(cmd, inst)
}

// Validate checks v — any Go value that marshals to the shape cmd's input
// schema describes — against that compiled schema, before any domain
// validator runs. A failure translates to a thingserr.ValidationError so the
// {field,code,detail} error contract stays uniform with the rest of the write
// path: code is always thingserr.ValidationError's constant "validation";
// field and detail.message come from the jsonschema/v6 error (see
// mapValidationError).
//
// v need not be the command's full payload struct — a caller may pass just
// the params sub-struct it already has in hand (e.g. an apply op's embedded
// db.CreateParams, without the op/ref wrapper fields), since the fields the
// schema requires beyond that (op, ref, id, …) are validated separately by
// the callers that already check them. Prefer ValidateRaw at command boundaries
// where the original JSON bytes are still available.
func Validate(cmd string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	var inst any
	if err := json.Unmarshal(b, &inst); err != nil {
		return err
	}
	return validateInstance(cmd, inst)
}

func validateInstance(cmd string, inst any) error {
	sch, err := compiled(cmd)
	if err != nil {
		return err
	}
	return validateCompiled(sch, inst)
}

func validateInstanceWithSchema(cacheKey string, input map[string]any, inst any) error {
	sch, err := compiledInput(cacheKey, input)
	if err != nil {
		return err
	}
	return validateCompiled(sch, inst)
}

func validateCompiled(sch *jsonschema.Schema, inst any) error {
	if err := sch.Validate(inst); err != nil {
		ve, ok := err.(*jsonschema.ValidationError)
		if !ok {
			return err
		}
		var status string
		if obj, ok := inst.(map[string]any); ok {
			status, _ = obj["status"].(string)
		}
		return mapValidationError(ve, status)
	}
	return nil
}

// applyBranchResult is applyBranchSchema's result: which oneOf branch of
// apply's schema matches inst's "op", if any, plus enough of the lookup's
// intermediate state (op, opPresent) for the caller to report an unknown op.
// A named struct instead of five positional returns.
type applyBranchResult struct {
	cacheKey  string
	branch    map[string]any
	found     bool
	op        string
	opPresent bool
}

func applyBranchSchema(inst any) applyBranchResult {
	obj, ok := inst.(map[string]any)
	if !ok {
		return applyBranchResult{}
	}
	op, ok := obj["op"].(string)
	if !ok {
		return applyBranchResult{}
	}
	cmd, ok := For("apply")
	if !ok || cmd.Input == nil {
		return applyBranchResult{op: op, opPresent: true}
	}
	branches, ok := cmd.Input["oneOf"].([]any)
	if !ok {
		return applyBranchResult{op: op, opPresent: true}
	}
	for _, rawBranch := range branches {
		branch, ok := rawBranch.(map[string]any)
		if !ok {
			continue
		}
		if branchOpConst(branch) == op {
			return applyBranchResult{cacheKey: "apply:" + op, branch: branch, found: true, op: op, opPresent: true}
		}
	}
	return applyBranchResult{op: op, opPresent: true}
}

func branchOpConst(branch map[string]any) string {
	props, ok := branch["properties"].(map[string]any)
	if !ok {
		return ""
	}
	opProp, ok := props["op"].(map[string]any)
	if !ok {
		return ""
	}
	op, _ := opProp["const"].(string)
	return op
}

// mapValidationError translates a jsonschema/v6 error tree into a single
// thingserr.ValidationError{field, message}. Field is a comma-joined list of
// every distinct instance location that failed (a dotted path per location,
// mirroring the former declaration gate's "outcome,conditions" style);
// message is the corresponding set of leaf-most ErrorKind LocalizedStrings,
// joined the same way.
//
// Every error jsonschema/v6 returns from Schema.Validate is wrapped in a
// synthetic root node (ErrorKind kind.Schema, "doesn't validate with $id")
// whose Causes hold the real complaints; a failing oneOf/allOf branch nests
// further, and an object with several failing sibling properties (e.g. both
// outcome and conditions blank under the declaration gate) collects one Cause
// per property. collectFieldErrors walks this tree: where a level's Causes
// all share one instance location, they're alternate explanations of the
// same failure (e.g. oneOf's two branches) — descend into the most specific
// one, exactly as a single-leaf walk would. Where a level's Causes span more
// than one instance location, they're independent sibling failures (e.g.
// outcome and conditions both blank) — every location is walked and
// reported, not just one.
//
// Where a level has more than one Cause, objValidate built that list by
// ranging over the instance's decoded JSON object — a Go map, so its
// iteration order (and thus Causes' order) is randomized per run. Sorting a
// copy before descending picks the same cause(s) every time for the same
// input, so field/message stay reproducible instead of flipping between
// "outcome" and "conditions" from one invocation to the next.
func mapValidationError(ve *jsonschema.ValidationError, status string) *thingserr.ValidationError {
	leaves := collectFieldErrors(ve, status)
	fields := make([]string, len(leaves))
	messages := make([]string, 0, len(leaves))
	seenMsg := map[string]bool{}
	for i, l := range leaves {
		fields[i] = l.field
		if !seenMsg[l.message] {
			seenMsg[l.message] = true
			messages = append(messages, l.message)
		}
	}
	return &thingserr.ValidationError{
		Field:   strings.Join(fields, ","),
		Message: strings.Join(messages, "; "),
	}
}

// fieldError is one resolved {field, message} pair produced by walking a
// single instance location down to its most specific leaf error.
type fieldError struct {
	field   string
	message string
}

// collectFieldErrors walks ve's Causes tree and returns one fieldError per
// distinct instance location that failed, in deterministic (sorted) order.
// See mapValidationError's doc for the same-location-vs-sibling-location
// distinction driving the descent.
func collectFieldErrors(ve *jsonschema.ValidationError, status string) []fieldError {
	if len(ve.Causes) == 0 {
		return []fieldError{{field: leafField(ve), message: leafMessage(ve, status)}}
	}

	causes := slices.Clone(ve.Causes)
	slices.SortFunc(causes, compareValidationErrors)

	// Group causes that share an instance location — they're contiguous after
	// the sort above, since location is its primary key.
	var groups [][]*jsonschema.ValidationError
	for _, c := range causes {
		if n := len(groups); n > 0 && sameLocation(groups[n-1][0], c) {
			groups[n-1] = append(groups[n-1], c)
		} else {
			groups = append(groups, []*jsonschema.ValidationError{c})
		}
	}

	if len(groups) == 1 {
		// A single location: these Causes are alternate explanations of one
		// failure (e.g. a oneOf's branches), not independent sibling fields.
		// Descend into the most specific one, same as a single-leaf walk.
		return collectFieldErrors(slices.MinFunc(groups[0], compareValidationErrors), status)
	}

	// Multiple locations: independent sibling failures. Report all of them.
	var out []fieldError
	for _, g := range groups {
		out = append(out, collectFieldErrors(slices.MinFunc(g, compareValidationErrors), status)...)
	}
	return out
}

func sameLocation(a, b *jsonschema.ValidationError) bool {
	return strings.Join(a.InstanceLocation, ".") == strings.Join(b.InstanceLocation, ".")
}

// leafField derives a leaf error's field name from its InstanceLocation.
//
// A "required" failure's InstanceLocation is the object missing the
// property, not the (nonexistent) property itself — plain InstanceLocation
// would leave field empty (or pointing at a container) for exactly the
// cases callers most want named: the declaration and terminal-message gates.
// kind.Required carries the missing names directly; append them (comma-joined
// for a multi-field gate, mirroring the former declaration gate's
// "outcome,conditions" style) so field still names the field(s) that need
// fixing.
func leafField(leaf *jsonschema.ValidationError) string {
	field := strings.Join(leaf.InstanceLocation, ".")
	if req, ok := leaf.ErrorKind.(*kind.Required); ok && len(req.Missing) > 0 {
		missing := strings.Join(req.Missing, ",")
		if field == "" {
			field = missing
		} else {
			field = field + "." + missing
		}
	}
	return field
}

func leafMessage(leaf *jsonschema.ValidationError, status string) string {
	if msg, ok := typeMigrationMessage(leaf); ok {
		return msg
	}
	if msg, ok := reservedPropertyMessage(leaf); ok {
		return msg
	}
	if msg, ok := gateMessage(leaf, status); ok {
		return msg
	}
	if msg, ok := titleMessage(leaf); ok {
		return msg
	}
	if msg, ok := subtypeMessage(leaf); ok {
		return msg
	}
	return leaf.ErrorKind.LocalizedString(printer)
}

// gateMessage restores the declaration and terminal-message gates' plain-
// language errors — formerly validateDeclarationGate and
// validateTerminalMessage in internal/db/validate.go — in place of the raw
// jsonschema/v6 text a failing "pattern" or "required" keyword would
// otherwise surface (e.g. `'   ' does not match pattern '\S'` or `missing
// property 'message'`). Both gates are expressed in the schema as an
// if/then: a "required" failure means the field was absent from the merged
// document (the create path, where outcome/conditions/message may be
// entirely unset), while a "pattern" failure against db.NonBlankPattern means
// the field was present but blank (the update path, where a stored prose
// field is always a string, so clearing it to "" trips the pattern instead of
// "required"). Both need the same message; only the ErrorKind differs. status
// is the value the row is being moved to — threaded down from the validated
// instance so the message can name it, matching the old validators' behavior.
func gateMessage(leaf *jsonschema.ValidationError, status string) (string, bool) {
	field := leafPropertyName(leaf)
	switch ek := leaf.ErrorKind.(type) {
	case *kind.Pattern:
		if ek.Want != db.NonBlankPattern {
			return "", false
		}
		switch field {
		case "outcome", "conditions":
			return fmt.Sprintf("must not be blank; required to enter status %q", status), true
		case "message":
			return fmt.Sprintf("must not be blank; required for terminal status %q", status), true
		}
	case *kind.Required:
		switch {
		case isDeclarationGateMissing(ek.Missing):
			return fmt.Sprintf("required to enter status %q", status), true
		case slices.Equal(ek.Missing, []string{"message"}):
			return fmt.Sprintf("required for terminal status %q", status), true
		}
	}
	return "", false
}

// isDeclarationGateMissing reports whether missing is the declaration gate's
// Required.Missing list: outcome, conditions, or both, and never empty. The
// gate always requires exactly {outcome, conditions}, so a Required failure
// on it lists a non-empty subset of that pair — distinct from the
// terminal-message gate's single-field {message}, handled separately above.
func isDeclarationGateMissing(missing []string) bool {
	if len(missing) == 0 || len(missing) > 2 {
		return false
	}
	for _, m := range missing {
		if m != "outcome" && m != "conditions" {
			return false
		}
	}
	return true
}

// titleMessage restores validateTitle's plain-language errors for the two
// title failures the reflected schema can express: the control-character
// pattern and the non-empty bound.
func titleMessage(leaf *jsonschema.ValidationError) (string, bool) {
	if leafPropertyName(leaf) != "title" {
		return "", false
	}
	switch ek := leaf.ErrorKind.(type) {
	case *kind.Pattern:
		if ek.Want == db.TitlePattern {
			return "must not contain a control character", true
		}
	case *kind.MinLength:
		return "must not be empty", true
	}
	return "", false
}

// subtypeMessage restores validateSubtype's plain-language errors for the
// two failures the reflected schema's allOf pattern pair can express: the
// non-blank clause (db.SubtypeValuePattern) and the shared control-character
// clause (db.TitlePattern).
func subtypeMessage(leaf *jsonschema.ValidationError) (string, bool) {
	if leafPropertyName(leaf) != "subtype" {
		return "", false
	}
	ek, ok := leaf.ErrorKind.(*kind.Pattern)
	if !ok {
		return "", false
	}
	switch ek.Want {
	case db.SubtypeValuePattern:
		return "must not be blank", true
	case db.TitlePattern:
		return "must not contain a control character", true
	}
	return "", false
}

// leafPropertyName returns the last element of leaf's InstanceLocation — the
// schema property name a "pattern" or "minLength" keyword failure points at
// directly, e.g. "title" or "conditions". Unlike leafField, which builds the
// client-facing field string (and, for "required" failures, appends the
// missing property names since InstanceLocation there is the containing
// object, not the absent property), this is the raw property under test —
// what gateMessage and titleMessage switch on to recognize which field
// failed.
func leafPropertyName(leaf *jsonschema.ValidationError) string {
	if len(leaf.InstanceLocation) == 0 {
		return ""
	}
	return leaf.InstanceLocation[len(leaf.InstanceLocation)-1]
}

func typeMigrationMessage(leaf *jsonschema.ValidationError) (string, bool) {
	if len(leaf.InstanceLocation) != 1 || leaf.InstanceLocation[0] != "type" {
		return "", false
	}
	enum, ok := leaf.ErrorKind.(*kind.Enum)
	if !ok {
		return "", false
	}
	got, ok := enum.Got.(string)
	if !ok {
		return "", false
	}

	validTypes := db.OxfordOr(db.ValidThingTypes())
	if got == "comment" {
		return fmt.Sprintf("comment is no longer a thing type; use `things comment` to capture a note (must be %s)", validTypes), true
	}
	if hint, ok := legacyTypeMigration[got]; ok {
		return fmt.Sprintf("type %q was removed in the type collapse; use %s (valid types: %s)", got, hint, validTypes), true
	}
	return "", false
}

var legacyTypeMigration = map[string]string{
	"issue": "work (subtype \"issue\")",
	"plan":  "work (subtype \"plan\")",
	"task":  "work",
	"note":  "work (subtype \"question\") or a comment",
}

func reservedPropertyMessage(leaf *jsonschema.ValidationError) (string, bool) {
	if len(leaf.InstanceLocation) != 2 || leaf.InstanceLocation[0] != "properties" {
		return "", false
	}

	key := leaf.InstanceLocation[1]
	if target, ok := db.PropertyKeyAliases()[key]; ok {
		return fmt.Sprintf("%s is the former name of %s; supply it as the top-level %s field", key, target, target), true
	}
	if slices.Contains(db.ColumnKeys(), key) {
		return fmt.Sprintf("%s is a column, not a property; supply it as a top-level field", key), true
	}
	return "", false
}

// compareValidationErrors orders two sibling errors deterministically by
// instance location then rendered message, so mapValidationError's descent
// picks the same cause on every run for the same failing input.
func compareValidationErrors(a, b *jsonschema.ValidationError) int {
	if c := strings.Compare(strings.Join(a.InstanceLocation, "."), strings.Join(b.InstanceLocation, ".")); c != 0 {
		return c
	}
	return strings.Compare(a.ErrorKind.LocalizedString(printer), b.ErrorKind.LocalizedString(printer))
}
