import { PrimeText } from "@things/server";
import { Layer } from "effect";
import { primeFiles } from "./primeFiles.ts";

export const layerPrimeText = Layer.succeed(PrimeText, primeFiles);
