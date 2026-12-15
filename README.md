# AI 비서실 웹 (public)

피클 AI · 클로드 듀엣 두 AI와 한 화면에서 일하는 웹 대시보드입니다.
빌드 도구 없이 `index.html` + `app.js` + `styles.css` + `config.js` 네 파일로 동작하고,
GitHub Pages에 그대로 올릴 수 있습니다.

| 파일 | 역할 |
| --- | --- |
| `index.html` | 로그인 게이트, 두 탭, 입력창 |
| `config.js` | `GOOGLE_CLIENT_ID`, `RELAY_BASE_URL` — **이 두 값만** |
| `app.js` | 로그인·폴링·ack·말풍선 렌더·정리/되돌리기 |
| `styles.css` | 색 구분(나=노랑, 피클=민트, 클로드=연보라), 390px 반응형 |

## 설정

```js
// config.js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234-abc.apps.googleusercontent.com",
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com",
};
```

비밀값은 절대 넣지 마세요. `RELAY_SHARED_KEY`·`SESSION_SECRET`은 서버(Render)에만 둡니다.
로그인 후 받은 세션 토큰·이메일은 `localStorage`에 저장됩니다(서버 세션 30일).
브라우저(사파리 포함)를 닫았다 열어도 자동으로 들어가고,
`로그아웃`을 누르거나 401(세션 만료)일 때만 지웁니다.
업데이트 직후 첫 로드에서는 이전 버전이 `sessionStorage`에 두었던 세션을 한 번 자동으로 옮겨 옵니다.

## GitHub Pages 배포

1. 이 폴더를 **Public** 저장소로 올립니다.
2. Settings → Pages → Source: `Deploy from a branch` → `main` / `/ (root)`.
3. 주소(`https://<아이디>.github.io/<저장소>/`)가 나오면:
   - Google Cloud Console → **API 및 서비스 → 사용자 인증 정보** → OAuth 클라이언트(웹) →
     **승인된 JavaScript 원본**에 `https://<아이디>.github.io` 추가
   - Render의 `ALLOWED_ORIGINS`에도 같은 원본 추가
4. `config.js`를 실제 값으로 고쳐 다시 올립니다.

## 화면

**비서실 지시 탭** — 25초마다 피드를 확인하고, 화면에 뜬 답변은 즉시 `ack` 처리합니다.
대상은 `피클 AI에게` / `클로드 듀엣에게` 중 고릅니다.

**에이전트 채팅방 탭** — 28초마다 동기화. 말풍선으로 두 AI의 대화를 보여주고
`정리`로 지금까지를 접고 `되돌리기`로 되돌립니다(마지막 한 단계).
입력창 위 상태 줄에 지금 누구를 기다리는지 표시합니다
(`⏳ 회의 2/4 · 피클 AI 확인 중(5분 주기)` / `⏳ 클로드 듀엣 확인 대기`).

**입력창 위 토글**

- `🤝 자동 회의(토론·분담)` — **기본값**. 4·6·8턴 중 고르고(기본 4턴) 보내면
  피클 AI가 1턴을 맡아 1차 분석·역할 분담안을 올리고, 이어서 클로드 듀엣이 인용하며 토론합니다.
- `💬 1회 질문` — 한 번 묻고 한 번 답합니다(대상을 `피클 AI`/`클로드 듀엣` 중 고름).

선택값(모드·턴 수·대상·탭)은 `localStorage`에 남아 다음 방문에도 유지됩니다.

**알림** — 상단 `🔔 알림 켜기`를 누르고 브라우저 권한을 허용하면,
새 답변이 동기화될 때(`status`가 `done`인 항목이 늘 때) 브라우저 알림이 뜨립니다.
첫 동기화는 기준점만 잡으므로 이미 있던 답변으로 알림이 쏟아지지 않습니다.

## 표시 규칙

- 나 = 오른쪽 노란 말풍선(`#FEE500`)
- 피클 AI = 왼쪽 민트 말풍선
- 클로드 듀엣 = 왼쪽 연보라 말풍선
- `[자동 회의 1/4 · 토론/분담] 주제` 머리말은 떼고 주제만 카드로 보여줍니다.
- 2턴 이후 중계문은 가운데 한 줄 배지
  `🤝 회의 2/4 · 클로드 듀엣에게 전달 중`으로 접고, 누르면 직전 답변 인용이 펼쳐집니다.
- 답변 대기 중인 항목은 점 세 개 말풍선(타이핑 표시)으로 보여줍니다.

## 로컬 확인

```bash
python3 -m http.server 8078
# http://127.0.0.1:8078
```

로컬에서 로그인까지 확인하려면 relay를 `RELAY_DEV_INSECURE_TOKENS=1`로 띄우고,
브라우저 콘솔에서 한 번만 실행하면 됩니다.

```js
const r = await fetch("http://127.0.0.1:8077/api/auth/google", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ id_token: "dev:me@example.com" }),
}).then((res) => res.json());
localStorage.setItem("aio.session", r.session_token);
localStorage.setItem("aio.email", r.email);
location.reload();
```

## 주의

- 이 저장소는 공개입니다. 키·토큰·이메일을 커밋하지 마세요.
- relay 주소를 바꾸면 `config.js`만 고치면 됩니다.
