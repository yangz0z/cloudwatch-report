import {
  CloudWatchLogsClient, GetQueryResultsCommand, StartQueryCommand, StopQueryCommand
} from "@aws-sdk/client-cloudwatch-logs";
import type { LogsReader } from "../application/ports.js";
import type { EventAggregate } from "../domain/incident.js";
import type { ReportWindow } from "../domain/report-window.js";

export const CLOUDWATCH_QUERY = `fields @timestamp,
  regex_replace(coalesce(\`service.name\`, \`frontend.service.name\`, "unknown-service"), "[^A-Za-z0-9._:-]", "_") as service,
  regex_replace(coalesce(\`error.classification\`, error_classification, "unclassified-error"), "[^A-Za-z0-9._:-]", "_") as category,
  regex_replace(coalesce(\`integration.name\`, integration_name, "internal"), "[^A-Za-z0-9._:-]", "_") as provider,
  regex_replace(coalesce(\`event.name\`, event_name, "unclassified-operation"), "[^A-Za-z0-9._:-]", "_") as operation,
  if(\`aspnetcore.endpoint\` like /^([A-Za-z][A-Za-z0-9_]*\\.)*Controllers\\.[A-Za-z][A-Za-z0-9_]{0,63}Controller\\.[A-Za-z][A-Za-z0-9_]{0,63} \\([A-Za-z][A-Za-z0-9_.-]{0,63}\\)$/ or \`aspnetcore.endpoint\` = "/chatHub", \`aspnetcore.endpoint\`, "/redacted") as endpointSource,
  regex_replace(coalesce(\`error.classification\`, error_classification, "UNCLASSIFIED_ERROR"), "[^A-Za-z0-9._:-]", "_") as errorCode,
  coalesce(\`http.response.status_code\`, http_status, 0) as httpStatus
| filter toupper(@@l) in ["ERROR", "FATAL"] or ispresent(\`error.classification\`) or ispresent(error_classification) or ispresent(\`integration.failure\`) or ispresent(integration_failure)
| stats count(*) as failureCount, sum(if(toupper(@@l) = "FATAL", 1, 0)) as fatalCount, min(@timestamp) as firstSeen, max(@timestamp) as lastSeen by service, category, provider, operation, endpointSource, errorCode, httpStatus
| sort fatalCount desc, failureCount desc
| limit 10000`;

export class CloudWatchLogsReader implements LogsReader {
  constructor(
    private readonly client: CloudWatchLogsClient,
    private readonly logGroupNames: readonly string[],
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  ) {}

  async readEvents(window: ReportWindow): Promise<readonly EventAggregate[]> {
    const started = await this.client.send(new StartQueryCommand({
      logGroupNames: [...this.logGroupNames],
      startTime: Math.floor(window.startMs / 1000),
      endTime: Math.ceil(window.endMs / 1000) - 1,
      queryString: CLOUDWATCH_QUERY
    }));
    if (!started.queryId) throw new Error("Logs Insights queryId 누락");
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const result = await this.client.send(new GetQueryResultsCommand({ queryId: started.queryId }));
      if (result.status === "Complete") return (result.results ?? []).map(parseResult);
      if (["Failed", "Cancelled", "Timeout", "Unknown"].includes(result.status ?? "")) {
        throw new Error(`Logs Insights 쿼리 실패: ${result.status}`);
      }
      await this.wait(1_000);
    }
    await this.client.send(new StopQueryCommand({ queryId: started.queryId }));
    throw new Error("Logs Insights 쿼리 제한시간 초과");
  }
}

function parseResult(fields: readonly { field?: string | undefined; value?: string | undefined }[]): EventAggregate {
  const values = Object.fromEntries(fields.flatMap(({ field, value }) => field && value ? [[field, value]] : []));
  const count = Number(values.failureCount);
  if (!Number.isInteger(count) || count < 1) throw new Error("Logs Insights 집계값 오류");
  const fatalCount = Number(values.fatalCount);
  if (!Number.isInteger(fatalCount) || fatalCount < 0 || fatalCount > count) throw new Error("Logs Insights Fatal 집계값 오류");
  const httpStatus = Number(values.httpStatus);
  return {
    level: fatalCount > 0 ? "fatal" : "error",
    service: required(values.service, "service"), category: required(values.category, "category"),
    provider: required(values.provider, "provider"), operation: required(values.operation, "operation"),
    endpoint: safeEndpoint(values.endpointSource), errorCode: required(values.errorCode, "errorCode"),
    ...(Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}), count,
    firstSeenKst: toKst(values.firstSeen), lastSeenKst: toKst(values.lastSeen)
  };
}

function safeEndpoint(value: string | undefined): string {
  if (!value) return "/redacted";
  const controllerAction = /^(?:[A-Za-z][A-Za-z0-9_]*\.)*Controllers\.([A-Za-z][A-Za-z0-9_]{0,63})Controller\.([A-Za-z][A-Za-z0-9_]{0,63}) \([A-Za-z][A-Za-z0-9_.-]{0,63}\)$/.exec(value);
  if (controllerAction) return `/${controllerAction[1]}/${controllerAction[2]}`;
  if (value === "/chatHub") return value;
  return "/redacted";
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Logs Insights ${name} 누락`);
  return value;
}

function toKst(value: string | undefined): string {
  const raw = required(value, "시각").replace(" ", "T");
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw}Z`;
  const time = Date.parse(normalized);
  if (!Number.isFinite(time)) throw new Error("Logs Insights 시각 오류");
  return new Date(time + 9 * 3_600_000).toISOString().replace("Z", "+09:00");
}
