import { access } from "@michaeldwan/rotta-worker/access";

export const options = { name: "rotta", auth: access() };
