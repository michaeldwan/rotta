import { render } from "solid-js/web";
import "./styles/tokens.css";
import { App } from "./App";

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
render(() => <App />, root);
