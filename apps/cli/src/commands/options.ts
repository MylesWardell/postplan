import { Option } from "commander";

export interface ApiUrlOptions {
  apiUrl?: string;
}

export function apiUrlOption(): Option {
  return new Option(
    "--api-url <origin>",
    "Choose the Postplan application origin (or set POSTPLAN_API_URL)",
  );
}
