import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { createClaudeAuth, leadsHarnesses, Missing } from "#buzz-claude-auth";

assert.equal(leadsHarnesses, true);
assert.match(renderToStaticMarkup(<Missing />), /Connect an Example account/);
assert.equal(createClaudeAuth(undefined).attentionLabel, "Connect Example");
