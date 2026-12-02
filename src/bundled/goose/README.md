# Goose

Create agents that run Goose and answer you in Buzz. Each conversation continues its own agent session.

## Getting started

1. Go to **Agents**, create an agent with **Goose** as its **Harness**, and choose its provider and model.
2. Configure access to your chosen provider. Buzz includes the Goose executable.
3. Mention your agent in a conversation to give it work.

Buzz runs goose in its own goose home (`~/Library/Application Support/Buzz/goose-home` on macOS, `~/.local/share/buzz/goose-home` on Linux), so your agents' sessions don't appear in the goose app or `goose session list`. That home links to your goose config, so the providers, models and keys you set up in goose stay shared.
