export interface TraceEntry {
  label: string;
  method: string;
  url: string;
  request_headers: Record<string, string>;
  request_body: unknown;
  status: number;
  response_headers: Record<string, string>;
  response_body: unknown;
}

export interface Diagnosis {
  root_cause_label: string;
  explanation: string;
}
