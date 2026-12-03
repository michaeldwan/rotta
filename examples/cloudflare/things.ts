import { access } from "@rotta/worker/access";

export const options = { name: "things", auth: access() };
