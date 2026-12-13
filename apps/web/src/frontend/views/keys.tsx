import type { Session } from "#auth/types";
import { config } from "#config";
import type { ApiKeySummary } from "@postplan/api";
import { getHomeUrl } from "@postplan/store/public-url";

import { Layout } from "../layout";
import { date } from "../shared";

export interface KeysPageProps {
  session: Session;
  keys: ApiKeySummary[];
  token?: string;
  keyName?: string;
}

export function KeysPage({ session, keys, token, keyName }: KeysPageProps) {
  const home = getHomeUrl({ publicBaseUrl: config.publicBaseUrl, requestBaseUrl: "" });
  // Never put an untrusted Host header into a command users paste into a shell.
  const origin = home && URL.canParse(home) ? new URL(home).origin : "";
  const login = /^https?:\/\/[a-z0-9.:[\]-]+$/i.test(origin)
    ? `postplan auth login --api-url ${origin}`
    : "postplan auth login --api-url YOUR_SERVER_ORIGIN";
  return (
    <Layout title="API keys" session={session} active="keys">
      <p class="eyebrow">Developer settings</p>
      <div class="heading">
        <div>
          <h1>A key to your workspace.</h1>
          <p class="muted">Connect your terminal and publish drafts to your account.</p>
        </div>
      </div>
      {token && (
        <section class="notice" role="status">
          <h2>{keyName} is ready</h2>
          <p>
            Copy this key now. It will only be shown once. Verify the server address, then paste the
            key at the login prompt.
          </p>
          <code class="token">{token}</code>
          <code>{login}</code>
        </section>
      )}
      <div class="grid">
        <section class="panel">
          <div class="panel-head">
            <h2>Your API keys</h2>
            <span class="muted">{keys.length} active</span>
          </div>
          {keys.length ? (
            <div class="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Last used · UTC</th>
                    <th>Access</th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((key) => (
                    <tr key={key.id}>
                      <td>
                        <strong>{key.name}</strong>
                        {key.id === "key_bootstrap" && <div class="repo">Operator-managed key</div>}
                        <div class="repo">Created {date(key.createdAt)}</div>
                      </td>
                      <td class="muted nowrap">{date(key.lastUsedAt)}</td>
                      <td>
                        <form method="post" action={`/cli/auth/keys/${key.id}/revoke`}>
                          <button class="secondary" aria-label={`Revoke ${key.name}`}>
                            Revoke
                          </button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div class="empty">
              <h2>No keys yet</h2>
              <p>Create a named key for each device or agent that publishes on your behalf.</p>
            </div>
          )}
        </section>
        <aside class="panel pad">
          <h2>Create a key</h2>
          <p class="muted">Give it a name you will recognize later.</p>
          <form method="post" action="/cli/auth/keys">
            <div class="field">
              <label for="key-name">Key name</label>
              <input id="key-name" name="name" placeholder="Work laptop" required maxLength={255} />
            </div>
            <button>Create API key</button>
          </form>
        </aside>
      </div>
      <div class="hint">
        <span>
          Use this fork’s CLI. Each key grants access to all your drafts. Keep it private.
        </span>
        {!token && <code>{login}</code>}
      </div>
    </Layout>
  );
}
