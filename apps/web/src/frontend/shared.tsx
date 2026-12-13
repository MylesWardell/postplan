import { config } from "#config";
import { getHomeUrl } from "@postplan/store/public-url";

export function cliOrigin() {
  // Never put an untrusted Host header into a command users paste into a shell.
  const home = getHomeUrl({ publicBaseUrl: config.publicBaseUrl, requestBaseUrl: "" });
  const origin = home && URL.canParse(home) ? new URL(home).origin : "";
  return /^https?:\/\/[a-z0-9.:[\]-]+$/i.test(origin) ? origin : "YOUR_SERVER_ORIGIN";
}

export const uploadCommand = () => `postplan upload ./plan.html --api-url ${cliOrigin()}`;

const dateFormatter = new Intl.DateTimeFormat("en", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export const date = (value: Date | null) => (value ? dateFormatter.format(value) : "—");
export const Status = ({ disabled }: { disabled: boolean }) => (
  <span class={`badge${disabled ? " paused" : ""}`}>{disabled ? "Disabled" : "Published"}</span>
);
