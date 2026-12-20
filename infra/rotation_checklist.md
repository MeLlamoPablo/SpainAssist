# Secret rotation checklist (after the git-crypt key rotation, 2026-12-20)

Until 2026-12-20, GPG wrapped the git-crypt key of this public repository (README.md, "Secrets
and git-crypt"). A quantum computer can unwrap that key, and then read every secret in the old
history. A secret is safe from this when it is rotated before such a computer exists, so none of
the items below is urgent. Each of them needs a person, a dashboard or a code change.

## Rotated on 2026-12-20

Terraform's apply and a few API calls rotated these, and deleted or disabled the old values:

- `coolify_root_password`, `coolify_api_token` (the bootstrap)
- `postgres_password` and the 5 `service_db_passwords`
- `github_webhook_secret`, `key_server_admin_token`, `feedback_admin_token`
- `litellm_master_key`, `litellm_ui_password`, `feedback_embeddings_key`
- `unleash_admin_token`, `unleash_admin_password`
- `glitchtip_secret_key`, `glitchtip_admin_password`
- `openrouter_api_key` (LiteLLM's), the evals key (`openrouter_api_key.evals`), and the eval
  judge's key (`tools/eval/secrets/openrouter.json`)
- `ssh_private_key`, and Coolify's GitHub deploy key (`tls_private_key.github_deploy`)

The new passwords for the Coolify, LiteLLM, Unleash and GlitchTip dashboards are in
`terraform.tfvars`. If a password manager keeps a copy of one of them, update that copy.

## To rotate: new values from a dashboard

For each item: make the new value, put it in `terraform.tfvars` (or `secrets/`), run
`./tf.sh apply`, check that the plan is clean, and then delete the old value in the same
dashboard.

- [ ] **`hcloud_token`**: Hetzner Console, project, Security, API tokens: a new Read & Write
      token. `./tf.sh plan` uses it at once.
- [ ] **`openrouter_management_key`**: OpenRouter, Settings, Management keys. `./tf.sh plan`
      uses it at once.
- [ ] **`parallel_api_key`**: Parallel's dashboard. The apply restarts LiteLLM and redeploys the
      key server.
- [ ] **`mapbox_secret_token`**: Mapbox account, Tokens: a secret token (`sk.`) with no extra
      scopes. The apply redeploys the maps server.
- [ ] **`partner_center_client_secret`**: Microsoft Entra admin center, App registrations, the
      app of `partner_center_client_id`, Certificates & secrets. The apply updates the GitHub
      Actions secret. The next release's `store` job tests it.
- [ ] **`aws_access_key_id`, `aws_secret_access_key`**: Terraform manages this key
      (`aws_iam_access_key.terraform`), but its IAM user cannot change its own keys. With an
      admin key in a file outside the repository:
      `./tf.sh apply -var-file=<admin.tfvars> -replace=aws_iam_access_key.terraform`. Then copy
      the new key from the state into `terraform.tfvars`, and run `./tf.sh plan`.
- [ ] **Apple App Store Connect API key** (`secrets/AuthKey_<id>.p8`, `apple_api_key_id`): App
      Store Connect, Users and Access, Integrations: a new key with the same role. Add the new
      `.p8`, set `apple_api_key_id`, apply, and make one release to test notarization. Then
      revoke the old key and delete its `.p8`.
- [ ] **Android upload key** (`secrets/android-upload.jks`,
      `android_upload_keystore_password`): make a new keystore (alias `upload`) and ask for an
      upload key reset in Play Console (App integrity). Google needs about 2 days. Then replace
      the `.jks` and the password, and apply. A new password alone does not help: the old
      `.jks` and the old password in the history still give the old key.

## Do not rotate yet

- **`developer-id.p12`** (Developer ID Application): its public key is in every signed app, so
  a quantum computer gets its private key from the public key. A new certificate does not
  help against this threat.
- **`key_encryption_key`**: the key server encrypts stored keys with it. A new value needs a
  migration that re-encrypts them. An attacker also needs a copy of the database.
- **`litellm_salt_key`**: LiteLLM encrypts the stored provider credentials with it.
- **`voucher_pepper`**: a new value makes every unused voucher invalid.
- **`feedback_user_id_secret`**: a new value breaks the link between old and new feedback IDs.

## Not secret

`ssh_extra_public_keys`, `apple_api_key_id`, `apple_api_issuer_id`, the Partner Center tenant,
client and seller IDs, the Google Play workload identity values, the Unleash frontend tokens
and the GlitchTip DSN.
