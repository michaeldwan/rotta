import { afterEach, beforeEach } from "vitest";
import { beginTest, endTest } from "./processes.ts";

beforeEach(beginTest);
afterEach(endTest);
