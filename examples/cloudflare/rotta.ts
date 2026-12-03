import { access } from "@rotta/worker/access";

export const options = { name: "rotta", auth: access() };
