# OpenRouter: the workspace LiteLLM's OpenRouter key (var.openrouter_api_key) belongs to, and that
# workspace's default guardrail, which applies to all of its traffic (keys and members can only
# narrow it). Both were made in the dashboard and imported (the import blocks below are no-ops
# once they are in the state). The key itself stays out of Terraform: it is pasted into
# terraform.tfvars like the other upstream keys.

resource "openrouter_workspace" "spain_assistant" {
  name = "Spain Assistant"
  slug = "spain-assistant"

  # Deleting the workspace would take LiteLLM's key, and so every chat call, with it.
  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = openrouter_workspace.spain_assistant
  id = "spain-assistant"
}

# Zero data retention for every provider, no endpoints that train on or publish prompts, and
# prompt-injection patterns redacted. A model without a ZDR endpoint is unreachable through it
# (docs/research/scan-frame-gate.md, 2026-10-05).
resource "openrouter_workspace_default_guardrail" "spain_assistant" {
  workspace_id = openrouter_workspace.spain_assistant.id

  enforce_zdr_anthropic = true
  enforce_zdr_google    = true
  enforce_zdr_openai    = true
  enforce_zdr_xai       = true
  enforce_zdr_other     = true

  enable_paid_model_training    = false
  enable_free_model_training    = false
  enable_free_model_publication = false

  content_filter_builtins = [
    {
      slug   = "regex-prompt-injection"
      action = "redact"
    },
  ]
}

import {
  to = openrouter_workspace_default_guardrail.spain_assistant
  id = "spain-assistant"
}

# --- Evals --------------------------------------------------------------------------------------

# A workspace of its own for eval runs (tools/eval), so their spend is capped and reported apart
# from users' chats. Evals must reach every model and provider, including ones without a ZDR
# endpoint, so nothing restricts them: only spend is capped, at $10 a day and $30 a month.
# Workspace budgets would do both, but OpenRouter sets them only with an organization's
# management key, and this account is personal. So the key caps the month and the workspace's
# default guardrail, which sets nothing but a budget, caps the day.
resource "openrouter_workspace" "evals" {
  name = "SpainAssist Evals"
  slug = "spainassist-evals"
}

resource "openrouter_workspace_default_guardrail" "evals" {
  workspace_id   = openrouter_workspace.evals.id
  limit_usd      = 10
  reset_interval = "daily"
}

# No expiry. ./tf.sh output -raw openrouter_evals_api_key
resource "openrouter_api_key" "evals" {
  name         = "SpainAssist Evals"
  workspace_id = openrouter_workspace.evals.id
  limit        = 30
  limit_reset  = "monthly"
}
