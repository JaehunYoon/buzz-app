import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { leadsHarnesses, Missing } from "#buzz-claude-auth";
import { ClaudeSetup } from "../../../src/bundled/claude-code/setup";

assert.equal(leadsHarnesses, true);
assert.match(renderToStaticMarkup(<Missing />), /Connect an Example account/);
assert.equal(new ClaudeSetup(undefined).auth.attentionLabel, "Connect Example");
