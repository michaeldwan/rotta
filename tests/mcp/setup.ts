import { afterAll } from "vitest";
import { stopServers } from "./launcher.js";

afterAll(stopServers);
