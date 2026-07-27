import type { Incident } from "../domain/incident.js";

const severityIcon = { critical: "🚨 Critical", warning: "⚠️ Warning", info: "ℹ️ Info" } as const;

export function fallbackReport(incident: Incident): string {
  const start = incident.firstSeenKst.slice(11, 16);
  const end = incident.lastSeenKst.slice(11, 16);
  const endpoint = incident.endpoint === "/redacted" ? "식별 불가" : `\`${incident.endpoint}\``;
  const details = [`전날 동일 오류 *${incident.count}건* 발생`, "", `*발생 시간*  ${start}~${end}`,
    `*요청 경로*  ${endpoint}`,
    `*7일 기준*  ${incident.isNewInSevenDayWindow ? "신규 오류 (이전 7일 0건)" : `일평균 ${incident.baselineDailyAverage}건 / 기준 대비 ${incident.increaseRatio}배`}`,
    `*분류*  ${incident.category}`, `*외부 서비스*  ${incident.provider}`, `*오류 코드*  \`${incident.errorCode}\``,
    `*문제*  ${incident.problem}`,
    `*예측 원인*  ${incident.likelyCauses.length > 0 ? incident.likelyCauses.join(", ") : "추가 근거 부족"} _(${incident.confidence})_`,
    `*사용자 영향*  ${incident.impact}`, `*권장 조치*  ${incident.recommendedActions.join(", ")}`]
    .map((line) => `> ${line}`).join("\n");
  return `*${severityIcon[incident.severity]} · ${incident.service} · ${incident.operation} 오류*\n\n` +
    `${details}\n\n` +
    `_근거: 동일한 구조화 오류 ${incident.count}건_`;
}
