#!/bin/sh
# agent-memory — Codex SessionStart hook (thin wrapper; logic lives in the CLI).
# TEMPLATE: the placeholder tokens in the three lines below are replaced at
# install time with the ABSOLUTE home root and the node binary, and
# AGENT_MEMORY_HOME is baked in alongside them — the CLI resolves the memory
# home from that env var at RUNTIME, and codex hook exec does not inherit
# your shell profile (no nvm/asdf node on PATH, no exported env).
AGENT_MEMORY_HOME="__AGENT_MEMORY_ROOT__"
export AGENT_MEMORY_HOME
exec "__NODE_BIN__" "__AGENT_MEMORY_ROOT__/bin/cli.js" session-start-codex
