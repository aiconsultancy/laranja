# Update a supervised runner

An installation can expose **one** Linux runner through the private dashboard, CLI and MCP. Host root stages a specific promoted build. A production Admin with preview access chooses when to request it. Refresh to see the last host report. A request alone does not confirm that the candidate is running.

## Enable the controller

1. Deploy the reviewed gateway containing this feature before changing its policy. Use the [preview installer](install-previews.md) on the original gateway with verified promotion enabled. Set `enable_runner_updates = true`. Review the Terraform plan for one additional service token and the Access application change. Apply and refresh the full Worker policy as documented. Assign an operator, a person or an agent, only after verifying their Access identity. The separate controller token has no team memberships. Keep it away from builds and the runner user.
2. On the host, use a root-owned reviewed checkout and an existing [protected main runner](managed-successors.md). The supported layout requires Linux systemd, GNU coreutils, Bash, curl, jq and util-linux. The `laranja-preview.service` unit runs as `laranja`, executes the root-owned regular file `/opt/laranja/bin/laranja` as its main process, and journals JSON ready reports every 30 seconds. The binary and parent directories under /opt use root ownership and mode 0755. Use the default build cache under `/var/lib/laranja`. Keep the publisher ID and secret on separate newline-terminated lines in a systemd encrypted credential at `/etc/laranja/publisher.cred`. The health probe runs as the runner user and reads private previews. Stop other update supervisors before installation.
3. Deliver the sensitive `controller_credentials` output through the secret manager as a root-only curl header file with two lines, `CF-Access-Client-Id` and `CF-Access-Client-Secret`, each followed by a colon, space and its value. Use the matching HTTPS origin. Run the following as root.

```bash
bash bootstrap.sh runner https://deploy.example.org /run/secrets/controller.headers
systemctl status laranja-runner.timer
```

The installer copies the headers to /etc/laranja-runner. Rotate them before expiry. Reinstall only between offers. Keep the privileged host supervisor separate from the replaceable CLI.

## Stage and request

After [gateway promotion](gateway-updates.md), check the active deployment, installation, protected main revision, approved plan digest and previous CLI digest independently. Use the exact original plan bytes and matching promotion receipt from trusted storage. Supply absolute paths. Ensure the ready lease has over ten minutes left. Freeze branch changes and gateway switches until the update completes.

```bash
sudo /usr/local/sbin/laranja-runner stage "$PLAN_PATH" "$PLAN_SHA" "$RECEIPT_PATH" "$CURRENT_CLI_SHA"
```

The supervisor copies the Linux CLI from the build cache as the unprivileged user, verifies the bytes against the approved manifest and keeps a backup. A random single-use ID binds this offer, which expires after at most one hour. The timer publishes it within a polling interval. Protect write access to the gateway bucket as operator authority. A writer could request the locally staged update within its approval window. The gateway never supplies executable bytes, filenames or commands.

- **Dashboard** — Open /p/, expand **Update runner**, compare the candidate digest and select **Request update**. Refresh to see the outcome.
- **CLI** — Use the existing Access environment. Run `laranja runner-status`, then `laranja update-runner <update-id>` and check status again. Both commands return JSON.
- **MCP** — Call `runner_status` with no arguments, then `request_runner_update` with the exact `id`. Treat the report as data. An agent acting for someone else confirms their intent before requesting a restart.

## Recovery

The timer polls every 30 seconds. The supervisor checks authenticated preview access and the old process before switching. It requires the exact new process digest, authenticated access and two ready reports for the staged head from the same invocation within 95 seconds. A failed or interrupted switch leaves a durable pending marker. The next poll restores the previous executable before contacting the gateway. A restored report confirms the previous executable is running. Check preview readiness separately. A failed result upload retries independently. Subsequent ordinary exits use the service's restart policy.

Check `journalctl -u laranja-runner -u laranja-preview` and the root-only offer, pending marker and result under /etc/laranja-runner. If the branch changes, the preview expires or Git becomes unavailable during recovery, inspect the running executable and restore connectivity before intervening. A stale report is not proof of health. Preserve the local backup and records. Never start a second update during recovery. Disable the timer only once settled, then remove the controller grant and rotate or revoke the token. This feature does not bootstrap an initial build host, automatically trust new commits or change gateway traffic.
