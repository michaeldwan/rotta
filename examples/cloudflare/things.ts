import { access } from "@things/worker/access";

export const options = { name: "things", auth: access() };
