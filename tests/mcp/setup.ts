import { afterAll, beforeAll } from "vitest";
import { acceptServers, stopServers } from "./launcher.js";

beforeAll(acceptServers);
afterAll(stopServers);
