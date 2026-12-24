# Personal Slack in private bot chats

Run this fork from source with the usual [development setup](../../.github/CONTRIBUTING.md). The change is on by default in this build. Installing a skill or changing settings in stock Orca 1.4.310 cannot load the fork's turn routing. Keep the installed app separate.

Use a new private Home chat on the host desktop with any bot running Codex. The selected Codex account must already have Slack authorized and its profile, workspace, recipient lookup and send tools available to that session. Keep normal approval prompts enabled. Orca's native Slack setup controls the bot identity separately.

- Ask to send a specific message now. Codex should show the verified sender, workspace, recipient or channel, thread and text for confirmation. Confirm that exact message in the same chat. Check the returned sender and link.
- To use the bot, explicitly say “send as the bot”. To select another authorized personal Slack MCP, name it explicitly. A draft request alone never authorizes sending.
- If the account, recipient or permissions cannot be verified, stop and resolve the issue. If delivery is uncertain, check Slack before taking any further action.

## Boundaries

Orca selects the personal routing instructions using host provenance and conversation records on each turn. Paired devices including mobile, commands, agent mail, external deliveries, group chats, teammate chats, automation runs and missing ownership records do not qualify. Waking thread replies still use the bot. Use a fresh private chat if an older conversation lacks a record.

Codex interprets intent, checks identity, requests confirmation and calls its own tools. This is an instruction policy. It does not intercept provider tool calls, guarantee exactly-once delivery, restrict already accessible MCP servers or add an authorization dialog. Use provider controls to restrict access for untrusted sessions. The fork grants no credentials or extra tool permissions.

## Rollback

Set `ORCA_PERSONAL_SLACK=0` in the host process environment, restart the fork and open a fresh chat to suppress the personal routing note. To restore all original instructions, return to the previous build. Neither action revokes existing connector permissions.
