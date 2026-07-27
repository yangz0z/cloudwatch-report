# CloudWatch AI Daily Slack Reporter

AWS CloudWatch Logs의 구조화된 오류를 매일 집계하고, 결정적 규칙으로 Incident를 만든 뒤 읽기 쉬운 Slack 리포트로 전송하는 TypeScript Lambda 예제다.

이 저장소는 공개 사용을 전제로 하며 실제 조직의 로그 그룹, endpoint, 오류 메시지, 장애 데이터 또는 credential을 포함하지 않는다. 저장소의 모든 이름과 데이터는 합성 예제다.

## 동작 방식

1. EventBridge Scheduler가 매일 09:00 KST에 Lambda 실행
2. Logs Insights가 전날과 직전 7일의 구조화된 `ERROR`·`FATAL` 이벤트를 안전한 필드로만 집계
3. `service + category + provider + operation + endpoint + errorCode + httpStatus`별 Incident와 7일 일평균 생성
4. Fatal·고위험 식별자·증가율·빈도를 결정적으로 평가해 상위 3개 선별
5. SSM 카탈로그, 표준 HTTP 의미 순서로 문제·예측 원인·영향·조치 근거 보강
6. 상위 3건을 OpenAI Structured Outputs 한 번으로 분석하고 미등록 오류는 보수적 가설로 표시
7. AI 호출 또는 검증 실패 시 결정적 fallback 리포트 전송
8. Scheduler와 Lambda 비동기 호출의 자동 재시도를 끄고 매일 한 번만 예약 시도

일일 선별은 특정 공급자나 오류 코드에 종속되지 않는다. 기본적으로 동일 오류 20건 이상을 Warning으로 보고하며, 7일 일평균보다 3배 이상 증가한 5건 이상의 오류도 Warning으로 올린다. HTTP 5xx는 1건부터 Warning 후보에 포함하고, 20건 이상 또는 5건 이상이면서 7일 평균의 3배 이상이면 Critical로 판정한다. `Fatal`, 7일 평균보다 5배 이상 증가한 10건 이상의 오류, 또는 안전하게 정규화된 식별자에서 데이터 손상·보안·deadlock·실제 raw body 저장 실패와 같은 고위험 신호가 확인돼도 Critical로 판정한다. 고위험 신호·HTTP 5xx·증가율·빈도 점수 순으로 상위 3건만 상세 보고하고, 나머지는 Critical·Warning 후보 수와 제외·후순위 건수로 표시한다. 임계값과 명시적 노이즈 제외는 SSM Detector Rule에서 오류별로 조정할 수 있다. OpenAI는 선별이나 심각도 판정을 하지 않는다. 카탈로그 또는 표준 프로토콜 근거는 변경할 수 없고, 미등록 오류에만 최대 medium confidence의 가설을 제안한다. 분석 지침은 `src/prompts/incident-analysis.instructions.md`에서 관리하며 Lambda 번들에 포함된다.

CloudWatch 원문, stack trace, request/response body, 사용자 식별자 및 credential은 OpenAI나 Slack으로 전달하지 않는다. ASP.NET Core endpoint metadata는 집계에 사용하되 허용된 controller/action 형식만 `/Account/SendVerifySMS`처럼 축약해 전달하며, 나머지는 `/redacted`로 대체한다.

## 우선순위 계산 기준

Incident는 아래 항목을 모두 더해 소수 둘째 자리까지 반올림한 `priorityScore` 내림차순으로 정렬한다. 점수가 같으면 발생 건수가 많은 Incident를 먼저 둔다. OpenAI는 이 점수와 상위 3건 선별에 관여하지 않는다.

| 점수 항목 | 가산점 | 판정 기준 |
|---|---:|---|
| Fatal | +10,000 | 집계된 동일 Incident 중 `FATAL` 로그가 1건 이상 존재 |
| 고위험 식별자 | +6,000 | `category + operation + errorCode`에 `fatal`, `panic`, `outofmemory`, `out_of_memory`, `corrupt`, `data_loss`, `deadlock`, `security`, `unauthorized`, `forbidden`, `payment`, `raw_body.store_failed` 중 하나가 독립된 식별자 구간으로 존재 |
| HTTP 5xx | +2,000 | HTTP 상태가 500~599 |
| 반복 HTTP 5xx | 추가 +1,000 | HTTP 5xx가 당일 5건 이상 |
| Critical HTTP 5xx | 추가 +2,000 | HTTP 5xx가 당일 20건 이상이거나, 5건 이상이면서 7일 평균의 3배 이상 |
| 최근 7일 신규 | +3,000 | 직전 7일에 동일한 Incident signature가 없음 |
| 주목 식별자 | +200 | `category + operation + errorCode`에 `exception`, `api_error`, `failure`, `failed` 중 하나가 포함 |
| 7일 평균 대비 증가율 | `min(증가율, 20) × 100` | `당일 건수 ÷ max(직전 7일 일평균, 1)`, 최대 +2,000 |
| 발생 빈도 | `log10(당일 건수 + 1) × 20` | 건수가 늘수록 완만하게 증가 |
| 중요도 | Info +10 / Warning +20 / Critical +30 | 아래 중요도 기준으로 결정 |

계산식은 다음과 같다.

```text
priorityScore =
  Fatal 점수
  + 고위험 식별자 점수
  + HTTP 5xx 단계별 점수
  + 최근 7일 신규 점수
  + 주목 식별자 점수
  + min(7일 평균 대비 증가율, 20) × 100
  + log10(당일 발생 건수 + 1) × 20
  + 중요도 점수
```

중요도는 점수 계산 전에 다음 순서로 결정한다.

| 중요도 | 판정 기준 |
|---|---|
| Critical | Fatal, Detector Rule의 Critical 임계값 이상, 10건 이상이면서 7일 평균의 5배 이상, 고위험 식별자, 또는 Critical HTTP 5xx |
| Warning | HTTP 5xx, 최근 7일 신규, Detector Rule의 Warning 임계값 이상(기본 20건), 5건 이상이면서 7일 평균의 3배 이상, 또는 주목 식별자가 있으면서 5건 이상 |
| Info | 위 조건에 해당하지 않음 |

최종 리포트는 `Info`와 `excludeFromDailyReport: true`인 Incident를 제외한 뒤 점수가 높은 최대 3건을 선택한다. 단, Fatal은 제외 규칙보다 우선한다.

`raw_body.spool_read_failed`, `raw_body.spool_write_failed`, `raw_body.spool_quarantine_failed`는 관측 데이터 처리의 후속 실패일 수 있으므로 이름만으로 고위험 +6,000점을 부여하지 않는다. 이들은 일반 Warning·증가율·빈도 규칙으로 평가하며, 실제 raw body 저장 실패를 뜻하는 `raw_body.store_failed`만 고위험으로 유지한다. 단, spool 오류라도 로그 수준이 Fatal이면 기존 Fatal +10,000점과 Critical 판정을 그대로 적용한다.

최근 7일 신규 여부는 자유 형식 메시지가 아니라 `service + category + provider + operation + endpoint + errorCode + httpStatus` signature로 비교한다. 예를 들어 원문 메시지에 SMS 실패가 적혀 있어도 구조화 필드가 평소 발생하던 `http.server.request.completed`로만 기록되면 SMS 실패를 별도 신규 오류로 인식하지 못한다. 중요한 연동 실패는 `error.classification`, `integration.name`, `event.name`에 안정적인 값을 기록해야 한다.

직전 7일 baseline 조회 자체가 실패하면 신규 오류로 단정하지 않으며 신규 +3,000점을 적용하지 않는다. 이 경우 증가율 대신 기본값 1을 사용하고, 현재일의 Fatal·고위험 식별자·절대 빈도 등을 기준으로 계속 선별한다.

## 기대하는 구조화 로그

애플리케이션 로그에는 다음과 같은 비식별 필드를 제공해야 한다. 예시는 모두 가상 데이터다. 현재 쿼리는 OpenTelemetry/Serilog 로그와의 호환을 위해 `service.name`, `frontend.service.name`, `error.classification`, `integration.name`, `event.name`, `aspnetcore.endpoint` 및 일부 snake_case 별칭을 읽는다. JSON의 `@l`은 Logs Insights 자동 발견 필드명 `@@l`로 조회한다. 식별자는 허용 문자만 남긴다. `aspnetcore.endpoint`는 `Example.Controllers.ItemsController.ReadItems (Example)` 같은 원문을 그대로 외부에 전달하지 않고, 허용된 애플리케이션 controller/action만 `/Items/ReadItems` 형태로 축약한다. 형식이 다르거나 동적 값이 포함된 endpoint는 `/redacted`로 처리하며 `url.path`, query string, 실제 요청 경로는 조회하지 않는다.

```json
{
  "@l": "Error",
  "service.name": "example-service",
  "error.classification": "UPSTREAM_TIMEOUT",
  "integration.name": "example-provider",
  "event.name": "fetch_resource",
  "integration.failure": true
}
```

자유 형식의 `message`, 전화번호, 이메일, token, request body 등은 집계 및 리포트 계약에 포함되지 않는다.

## 요구 사항

- Node.js 22.13 이상
- AWS SAM CLI
- AWS 배포 권한
- OpenAI Project API key
- `chat:write` 권한을 가진 Slack Bot token

로컬 fixture 테스트에는 AWS 계정, Docker, OpenAI key, Slack token이 필요하지 않다. 운영 시크릿을 로컬 파일이나 `.env`로 복사할 필요도 없다.

## 안전한 로컬 실행

```bash
npm install
npm run local -- --report-date 2030-01-14
```

기본적으로 다음 합성 fixture를 사용한다.

- `fixtures/events.example.json`
- `fixtures/detector-rules.example.json`

실행 결과는 Slack에 보내지 않고 stdout에 JSON 한 줄로 출력한다. AWS SDK, OpenAI, Slack 네트워크 호출도 발생하지 않는다.

```json
{"messageId":"local-2030-01-14","reportDate":"2030-01-14","text":"..."}
```

다른 합성 fixture를 사용하려면 경로를 명시한다.

```bash
npm run local -- \
  --report-date 2030-01-14 \
  --events fixtures/events.example.json \
  --rules fixtures/detector-rules.example.json
```

실제 운영 로그나 credential을 fixture에 넣거나 커밋하지 않는다. `sam local invoke`는 운영 AWS 어댑터를 실행하므로 이 로컬 fixture 명령과 목적이 다르다.

## 검증

```bash
npm install
npm run check
npm audit
sam validate --lint
sam build
```

## 준비할 값

### OpenAI API key

1. [OpenAI Platform API keys](https://platform.openai.com/settings/organization/api-keys)에서 이 앱 전용 Project/API key 생성
2. [Usage](https://platform.openai.com/usage)와 Project 설정에서 사용량 확인 및 예산 경보 구성
3. 발급된 key는 코드, `.env`, shell history, Git 저장소에 기록하지 않고 AWS Secrets Manager에만 저장

OpenAI 공식 [production best practices](https://developers.openai.com/api/docs/guides/production-best-practices#api-keys)도 key를 코드나 공개 저장소에 두지 말고 secret 관리 서비스로 주입하도록 권장한다.

### Slack Bot token과 channel ID

1. [Slack App 설정](https://api.slack.com/apps)에서 새 앱 생성
2. `OAuth & Permissions` → `Bot Token Scopes`에서 `chat:write` 추가
3. `Install to Workspace` 또는 `Reinstall to Workspace` 실행
4. `Bot User OAuth Token`의 `xoxb-` token 확인
5. 리포트 대상 채널에서 `/invite @앱이름`으로 Bot 초대
6. 채널 상세 화면에서 channel ID 복사

Slack 공식 [앱 설정 가이드](https://docs.slack.dev/app-management/quickstart-app-settings/)에 따르면 `chat:write`가 메시지 전송 권한이며, Bot이 채널에 참여하지 않는다면 별도 `chat:write.public` 권한이 필요할 수 있다. 이 앱은 최소 권한을 위해 Bot을 대상 채널에 직접 초대하는 방식을 권장한다.

## AWS 설정

### Secrets Manager

앱 전용 secret `/cloudwatch-report/prod/credentials`를 만들고 credential 두 개만 저장한다. AWS Console에서 Secrets Manager → `Store a new secret` → `Other type of secret` → Key/value 방식으로 입력하는 것이 shell history 노출을 피하기 쉽다.

```json
{
  "openaiApiKey": "replace-at-deploy-time",
  "slackBotToken": "replace-at-deploy-time"
}
```

### SSM Parameter Store

`/cloudwatch-report/prod/detector-rules`라는 `String` parameter를 만들고 Detector Rule JSON만 저장한다. 기존 v1 배열과 근거 정보를 포함한 v2 카탈로그를 모두 읽을 수 있다. 기존 Lambda가 v2를 읽지 못하므로 코드 배포가 완료되기 전에는 운영 parameter를 v2로 바꾸지 않는다.

```json
[
    {
      "errorCode": "UPSTREAM_TIMEOUT",
      "service": "example-service",
      "provider": "example-provider",
      "operation": "fetch_resource",
      "knownCause": "가상 upstream의 응답 지연",
      "recommendedActions": ["가상 provider 상태 확인"],
      "warningThreshold": 5,
      "criticalThreshold": 20,
      "excludeFromDailyReport": false
    }
]
```

v2는 다음 구조다. `sourceEvidence`는 카탈로그 검토 근거로만 보관하며 OpenAI와 Slack에는 전달하지 않는다.

```json
{
  "schemaVersion": 2,
  "source": {
    "repository": "example/repository",
    "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "generatedAt": "2030-01-15T00:00:00.000Z"
  },
  "rules": [{
    "match": { "errorCode": "UPSTREAM_TIMEOUT", "service": "example-service" },
    "problem": "외부 연동 응답 지연",
    "likelyCauses": ["외부 API 응답 시간 초과"],
    "impact": "일부 요청 지연 또는 실패",
    "recommendedActions": ["외부 API 상태와 응답 시간 확인"],
    "confidence": "high",
    "sourceEvidence": [{ "path": "src/example.ts", "rationale": "오류 변환 코드 확인" }]
  }]
}
```

AWS 공식 문서의 [Parameter Store parameter 생성 방법](https://docs.aws.amazon.com/systems-manager/latest/userguide/param-create-cli.html)에 따라 Console 또는 AWS CLI로 생성할 수 있다. 현재 앱은 `String` parameter만 지원한다. 규칙을 비밀로 취급해야 한다면 별도 설계로 `SecureString`, `WithDecryption`, 제한된 KMS 복호화 권한을 함께 추가해야 한다.

반복되지만 운영 알림이 필요 없는 오류는 해당 규칙에 `"excludeFromDailyReport": true`를 지정한다. 단, `Fatal`은 제외 규칙보다 우선해 항상 보고 후보에 포함한다. 이름에 `test`나 `health`가 포함됐다는 이유만으로 자동 제외하지 않으므로, 실제 장애가 조용히 숨겨지는 것을 방지한다.

Detector Rule의 원인·조치, 구조화 로그의 service·provider·operation·안전하게 축약한 endpoint·errorCode, 발생 건수, 7일 일평균과 증가율은 OpenAI 및 Slack으로 전달된다. 외부 공유 승인을 받은 비민감 운영 정보만 사용하고, 내부 hostname·사용자 ID·credential·자유 형식 오류 원문을 넣지 않는다. operation은 애플리케이션이 통제하는 `event.name`/`event_name`만 사용하며 SourceContext, ActionName, `url.path`, 원문 메시지는 조회하지 않는다.

### Lambda 환경변수

SAM이 배포 시 다음 값을 Lambda에 주입한다.

- `SLACK_CHANNEL_ID`: 대상 channel ID
- `DETECTOR_RULES_PARAMETER_NAME`: SSM parameter 이름
- `LOG_GROUP_NAMES`: 조회할 로그 그룹 이름
- `OPENAI_MODEL`: 사용할 OpenAI 모델

## 배포

```bash
sam build
sam deploy --guided
```

배포 과정에서 다음 값을 환경에 맞게 입력한다.

- `LogGroupNames`: 쉼표로 구분한 로그 그룹 이름
- `LogGroupArns`: IAM에서 조회를 허용할 로그 그룹 ARN 목록
- `SecretId`: credential만 보관한 secret ID
- `SecretArn`: Lambda가 읽을 단일 secret의 전체 ARN
- `SlackChannelId`: 대상 Slack channel ID
- `DetectorRulesParameterName`: Detector Rule SSM parameter 이름
- `DetectorRulesParameterArn`: Lambda가 읽을 단일 parameter ARN
- `OpenAiModel`: 사용할 Structured Outputs 지원 모델
- `AlarmTopicArn`: 선택적 실패 알람 SNS topic

Lambda가 VPC에 연결되어 있다면 OpenAI와 Slack API 호출을 위한 NAT 또는 적절한 egress가 필요하다.

## 범위와 제약

- 기본 쿼리는 Fatal을 우선해 최대 10,000개 오류 집계를 반환
- 7일 일평균 조회 때문에 매일 전날 1일과 이전 7일 구간을 각각 한 번씩 스캔하며, 조회 범위 기준 기존 1일 집계보다 스캔량과 비용이 약 8배까지 증가할 수 있음
- baseline 조회 실패 시 현재일 절대 빈도·Fatal·고위험 식별자만으로 리포트를 계속 생성하고 수집 실패를 Slack 요약에 표시
- 빈도·증가율·Fatal·고위험 식별자·Detector Rule을 결정적으로 평가하고 상위 3개 Incident만 상세 보고
- 미등록 오류는 `원인 미확정`으로 표시
- 여러 Incident는 고위험 신호, 7일 증가율, 발생 건수를 조합한 결정적 점수 순으로 정렬
- Scheduler 전달 및 Lambda 비동기 실행의 자동 재시도는 0회로 설정
- Slack의 HTTP 429 응답에 대한 짧은 요청 단위 재시도와 OpenAI 실패 시 fallback은 유지
- 수동 재실행이나 AWS 서비스의 at-least-once 전달로 같은 날짜가 다시 호출되면 Slack 메시지가 중복될 수 있음
- 실행 실패 시 해당 날짜의 리포트는 자동 재시도되지 않으며 실패 Alarm으로만 확인
- CloudWatch Alarm 이력 병합과 실시간 경보는 현재 범위에 포함되지 않음

## 공개 저장소 안전 원칙

- 실제 조직명, domain, account ID, ARN, 로그 그룹 및 endpoint 커밋 금지
- `.env`, SAM 산출물, coverage, credential 파일 커밋 금지
- 공개 전 working tree와 전체 Git 이력에 secret scanner 실행
- 실제 Detector Rule과 장애 fixture는 비공개 저장소 또는 AWS 설정에서만 관리
