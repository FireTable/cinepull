export type Lang = "en" | "zh-CN" | "ja" | "ko";

export const LANG_COOKIE_NAME = "cinepull_lang";

export const SUPPORTED_LANGS: ReadonlyArray<{ code: Lang; label: string }> = [
  { code: "en", label: "English" },
  { code: "zh-CN", label: "简体中文" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
];

export function normalizeLang(raw: string | null | undefined): Lang {
  if (typeof raw !== "string") return "en";
  const clean = raw.trim().toLowerCase().replaceAll("_", "-");
  if (!clean) return "en";
  if (clean === "zh" || clean.startsWith("zh-")) return "zh-CN";
  if (clean === "ja" || clean === "jp" || clean.startsWith("ja-")) return "ja";
  if (clean === "ko" || clean === "kr" || clean.startsWith("ko-")) return "ko";
  return "en";
}

export function pickLangFromAcceptLanguage(header: string | null | undefined): Lang {
  if (typeof header !== "string" || !header.trim()) return "en";
  const candidates: Array<{ tag: string; q: number; idx: number }> = [];
  const parts = header.split(",");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]?.trim();
    if (!part) continue;
    const segments = part.split(";");
    const tag = segments[0]?.trim().toLowerCase() ?? "";
    if (!tag || tag === "*") continue;
    let q = 1;
    for (let j = 1; j < segments.length; j += 1) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(segments[j]?.trim() ?? "");
      if (m) {
        const parsed = Number.parseFloat(m[1]);
        if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
      }
    }
    if (q > 0) {
      candidates.push({ tag, q, idx: i });
    }
  }
  candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.idx - b.idx));
  for (const c of candidates) {
    const clean = c.tag.replaceAll("_", "-");
    if (clean === "zh" || clean.startsWith("zh-")) return "zh-CN";
    if (clean === "ja" || clean === "jp" || clean.startsWith("ja-")) return "ja";
    if (clean === "ko" || clean === "kr" || clean.startsWith("ko-")) return "ko";
    if (clean === "en" || clean.startsWith("en-")) return "en";
  }
  return "en";
}

const EN_DICTIONARY = {
  "nav.agent": "Agent",
  "nav.signIn": "Sign in",
  "nav.light": "Light",
  "nav.dark": "Dark",
  "nav.switchToLight": "Switch to light theme",
  "nav.switchToDark": "Switch to dark theme",
  "nav.language": "Language",
  "nav.langBtn": "中文",
  "hero.title": "Pull any video.",
  "hero.subtitle": "Paste a URL or share text anywhere.",
  "input.label": "Video link or share text",
  "input.placeholder": "Paste URL or Douyin / Bilibili share text…",
  "input.clear": "Clear",
  "input.submit": "Pull",
  "stage.auto": "Optimal stream selected automatically",
  "mode.video": "Video",
  "mode.audio": "Audio only",
  "mode.text": "Transcript",
  "mode.quality": "Quality ▾",
  "stage.expiry": "Auto-deletes in 30m",
  "stage.ready": "Ready · Auto-deletes in 30m",
  "stage.copied": "Direct link copied",
  "stage.copy": "Copy link",
  "stage.delete": "Delete",
  "stage.details": "Details",
  "stage.sourceLink": "Source",
  "stage.streamCap720p": "Public stream capped at 720p",
  "stage.subtitlesAvailable": "Subtitles",
  "stage.freeBadge": "Free",
  "cta.download": "Download",
  "cta.pulling": "Pulling",
  "cta.save": "Save",
  "cta.saved": "Saved",
  "footer.skill": "MCP & Skill",
  "footer.note": "Auto-deletes after 30m · Trademarks belong to their respective owners",
  "modal.close": "Close",
  "auth.title": "Sign in to Cinepull",
  "auth.guestSub": "Guest · 1 daily credit · 720p",
  "auth.github": "Continue with GitHub",
  "auth.google": "Continue with Google",
  "auth.or": "or email",
  "auth.email": "Email",
  "auth.password": "Password",
  "auth.passPlaceholder": "Minimum 8 characters",
  "auth.emailBtn": "Sign in with Email",
  "auth.note":
    "Powered by Better Auth. Signing in creates a 7-day session, issues scoped API keys for AI agents, and lets missions unlock 4K UHD without subscriptions.",
  "auth.unlimited": "Unlimited",
  "tier.colState": "State",
  "tier.colDaily": "Daily",
  "tier.colMax": "Max",
  "tier.guest": "Guest",
  "tier.signed": "Signed in",
  "tier.starred": "3 Stars Unlocked",
  "tab.missions": "Missions",
  "tab.agent": "Agent & API",
  "tab.logs": "Logs",
  "auth.signOut": "Sign out",
  "m1.title": "Connect GitHub Account",
  "m1.desc": "2 daily credits · 1080p downloads & API keys",
  "m1.status": "Verified",
  "m2.title": "Star {repo} on GitHub",
  "m2.desc": "+1 bonus credit upon verification",
  "m2.btn": "Verify Star →",
  "m2.done": "Verified",
  "m2.verifying": "Verifying…",
  "m4.title": "Complete all 3 Star missions",
  "m4.desc": "Unlocks 4K UHD · +1 bonus credit · 6 daily · 2× parallel",
  "m4.unlockBtn": "Unlock 4K →",
  "m4.done": "Unlocked",
  "m4.prereq": "Complete all 3 GitHub Star missions first.",
  copy: "Copy",
  copied: "Copied",
  "log.source": "Source",
  "log.target": "Target",
  "log.credits": "Credits",
  "log.retention": "Retention",
  cr: "cr",
  creditsUnit: "Credits",
  unlocked: "Unlocked",

  // Extended runtime UI strings
  "stage.probing": "Probing",
  "stage.starting": "Starting",
  "stage.untitled": "Untitled media",
  "stage.noOptions": "No formats available in this mode",
  "stage.expired": "Expired",
  "stage.readyPrefix": "Ready · ",
  "stage.autoDeletesPrefix": "Auto-deletes in ",
  "auth.selfHostSub": "Self-hosted · Unlimited · 4K UHD",
  "auth.name": "Name",
  "auth.namePlaceholder": "Your name",
  "auth.signUpBtn": "Create account with Email",
  "auth.switchToSignUp": "New here? Create an account",
  "auth.switchToSignIn": "Already have an account? Sign in",
  "auth.checkEmail":
    "Account created. Check your inbox for the verification link before signing in.",
  "auth.oauthUnavailable": "OAuth provider is not configured on this server.",
  "auth.invalidCreds": "Sign-in failed. Check your email, password, or verification status.",
  "auth.firetableId": "Continue with FireTable",
  "auth.completing": "Completing sign-in…",
  "auth.completeDone": "Signed in. You can close this window.",
  "auth.completeFailed": "Sign-in was cancelled or failed. Please try again.",
  "m1.connectBtn": "Connect GitHub →",
  "m1.notLinked": "GitHub isn't linked yet. Click here to connect via FireTable Auth, then verify.",
  "m1.logtoReauth": "Sign in with GitHub via FireTable to verify repository stars.",
  "m1.logtoDesc": "Used to verify repository stars on GitHub",
  "m1.unavailable": "Unavailable",
  "m2.notStarred": "Star not detected on {repo}. Star on GitHub first, then verify.",
  "m2.openRepoBtn": "Star on GitHub →",
  "m2.rewardQuality": "4K UHD",
  "m2.rewardBonus": "+1 Credit",
  "m2.rewardDaily": "6 / day",
  "m4.rewardBonus": "+1 Credit",
  "ent.credits": "Credits left",
  "ent.maxQuality": "Max quality",
  "ent.dailyPlan": "Daily reset",
  "ent.perDay": "/ day",
  "ent.parallel": "parallel",
  "q.unlockSignIn": "Sign in",
  "q.unlockStar": "Star repo",
  "keys.namePlaceholder": "Key label (e.g. Claude Desktop)",
  "keys.create": "Create key",
  "keys.creating": "Creating…",
  "keys.revoke": "Revoke",
  "keys.empty": "No API keys yet. Create one to connect MCP or CLI clients.",
  "keys.createdNotice": "Copy this key now — it will only be shown once.",
  "keys.agentPromptLabel": "Copy prompt for any AI Agent (auto-configure)",
  "keys.agentPromptTemplateNotice": "Or copy this template prompt and replace <YOUR_API_KEY>:",
  "keys.signInRequired": "Sign in to issue scoped cp_live_ API keys.",
  "log.empty": "No recent downloads yet.",
  "log.inline": "Inline",
  "log.permanent": "Permanent",
  "error.ssrfBlocked":
    "Blocked URL: private, loopback, or metadata network addresses are not allowed.",
  "error.turnstile": "Verification failed. Please complete the Turnstile check and try again.",
  "error.rateLimited": "Too many requests right now. Please wait a moment and try again.",
  "error.insufficientCredits": "Insufficient daily or bonus credits for this quality.",
  "error.insufficientCreditsGuest":
    "Guest daily limit reached (1/day). Sign in for 2 daily credits & 1080p.",
  "error.ctaSignIn": "Sign in →",
  "error.ctaMissions": "Unlock more →",
  "error.qualityLocked":
    "This quality requires a higher tier. Sign in or complete missions to unlock.",
  "error.noSubtitles": "No subtitles or captions were found for this media.",
  "error.generic": "Request failed. Please verify the link and try again.",
} as const;

export type I18nKey = keyof typeof EN_DICTIONARY;

export const I18N_DICTIONARY: Record<Lang, Record<I18nKey, string>> = {
  en: EN_DICTIONARY,
  "zh-CN": {
    "nav.agent": "Agent 接入",
    "nav.signIn": "登录",
    "nav.light": "浅色",
    "nav.dark": "暗色",
    "nav.switchToLight": "切换到浅色模式",
    "nav.switchToDark": "切换到深色模式",
    "nav.language": "语言",
    "nav.langBtn": "EN",
    "hero.title": "一贴即下",
    "hero.subtitle": "粘贴视频链接或完整分享口令，页面任意位置均可直接粘贴。",
    "input.label": "视频链接或分享口令",
    "input.placeholder": "粘贴链接，或抖音 / B 站 / 小红书整段分享文案…",
    "input.clear": "清空",
    "input.submit": "拉取",
    "stage.auto": "已自动为你匹配最优画质",
    "mode.video": "视频",
    "mode.audio": "仅音频",
    "mode.text": "字幕稿",
    "mode.quality": "切换画质 ▾",
    "stage.expiry": "30 分钟后自动销毁",
    "stage.ready": "已就绪 · 30 分钟后自动销毁",
    "stage.copied": "下载直链已复制",
    "stage.copy": "复制直链",
    "stage.delete": "立即删除",
    "stage.details": "视频信息",
    "stage.sourceLink": "原链接",
    "stage.streamCap720p": "免登接口流最高 720p",
    "stage.subtitlesAvailable": "含字幕",
    "stage.freeBadge": "免费",
    "cta.download": "下载",
    "cta.pulling": "正在拉取",
    "cta.save": "保存到本地",
    "cta.saved": "已保存",
    "footer.skill": "MCP 与 Skill",
    "footer.note": "临时文件 30 分钟后自动销毁 · 平台商标归各自权利人所有",
    "modal.close": "关闭",
    "auth.title": "登录 Cinepull",
    "auth.guestSub": "访客 · 每日 1 点 · 最高 720p",
    "auth.github": "使用 GitHub 继续",
    "auth.google": "使用 Google 继续",
    "auth.or": "或邮箱登录",
    "auth.email": "邮箱",
    "auth.password": "密码",
    "auth.passPlaceholder": "至少 8 位密码",
    "auth.emailBtn": "邮箱密码登录",
    "auth.note":
      "基于 Better Auth 体系：登录后保持 7 天会话，可签发 AI Agent 专用 API Key，并通过任务直接解锁 4K 超清与更高额度。",
    "auth.unlimited": "无限",
    "tier.colState": "状态",
    "tier.colDaily": "每日额度",
    "tier.colMax": "最高画质",
    "tier.guest": "访客",
    "tier.signed": "已登录",
    "tier.starred": "完成 3 项 Star",
    "tab.missions": "任务解锁",
    "tab.agent": "Agent 与 API",
    "tab.logs": "下载日志",
    "auth.signOut": "退出登录",
    "m1.title": "绑定 GitHub 账号",
    "m1.desc": "每日 2 点额度 · 解锁 1080p 与 API Key",
    "m1.status": "已验证",
    "m2.title": "Star 开源仓库 {repo}",
    "m2.desc": "验证点亮即赠 +1 点额度",
    "m2.btn": "校验 Star →",
    "m2.done": "已点亮",
    "m2.verifying": "校验中…",
    "m4.title": "完成以上 3 个 Star 任务",
    "m4.desc": "永久解锁 4K 超清 · 额外 +1 点 · 每日 6 点 · 2× 并发",
    "m4.unlockBtn": "解锁 4K →",
    "m4.done": "已解锁",
    "m4.prereq": "请先点亮以上全部 3 个 GitHub 仓库。",
    copy: "复制",
    copied: "已复制",
    "log.source": "来源",
    "log.target": "目标",
    "log.credits": "点数",
    "log.retention": "清理倒计时",
    cr: "点",
    creditsUnit: "点额度",
    unlocked: "已解锁",

    // Extended runtime UI strings
    "stage.probing": "解析中",
    "stage.starting": "准备中",
    "stage.untitled": "未命名媒体",
    "stage.noOptions": "当前模式暂无可用格式",
    "stage.expired": "已过期",
    "stage.readyPrefix": "已就绪 · ",
    "stage.autoDeletesPrefix": "自动销毁倒计时 ",
    "auth.selfHostSub": "自托管模式 · 无限制 · 4K 超清",
    "auth.name": "昵称",
    "auth.namePlaceholder": "输入昵称",
    "auth.signUpBtn": "使用邮箱注册",
    "auth.switchToSignUp": "还没有账号？注册新账号",
    "auth.switchToSignIn": "已有账号？返回登录",
    "auth.checkEmail": "账号已创建，请先查收验证邮件并点击验证链接。",
    "auth.oauthUnavailable": "当前服务器未配置该 OAuth 登录方式。",
    "auth.invalidCreds": "登录失败，请检查邮箱、密码或邮箱验证状态。",
    "auth.firetableId": "使用 FireTable 登录",
    "auth.completing": "正在完成登录…",
    "auth.completeDone": "已登录，可以关闭此窗口。",
    "auth.completeFailed": "登录已取消或失败，请重试。",
    "m1.connectBtn": "绑定 GitHub →",
    "m1.notLinked": "尚未绑定 GitHub，点击此处前往 FireTable Auth 绑定后再校验。",
    "m1.logtoReauth": "请先通过 FireTable 的 GitHub 登录授权，再校验仓库 Star。",
    "m1.logtoDesc": "仅用于校验开源仓库 Star 状态",
    "m1.unavailable": "服务端未配置",
    "m2.notStarred": "尚未检测到对 {repo} 的 Star，请先前往 GitHub 点亮后再校验。",
    "m2.openRepoBtn": "前往 Star →",
    "m2.rewardQuality": "4K 超清",
    "m2.rewardBonus": "+1 点额度",
    "m2.rewardDaily": "6 点 / 天",
    "m4.rewardBonus": "+1 点额度",
    "ent.credits": "可用点数",
    "ent.maxQuality": "最高画质",
    "ent.dailyPlan": "每日重置",
    "ent.perDay": "点 / 天",
    "ent.parallel": "并发",
    "q.unlockSignIn": "登录解锁",
    "q.unlockStar": "Star 解锁",
    "keys.namePlaceholder": "密钥名称（如 Claude Desktop）",
    "keys.create": "创建密钥",
    "keys.creating": "创建中…",
    "keys.revoke": "吊销",
    "keys.empty": "暂无 API Key，创建后可用于 MCP 与 CLI 调用。",
    "keys.createdNotice": "请立即复制保存此密钥，关闭后将不再完整显示。",
    "keys.agentPromptLabel": "复制指令发给任意 Agent（自动完成配置）",
    "keys.agentPromptTemplateNotice":
      "也可复制通用配置模板，把其中的 <YOUR_API_KEY> 替换为你保存的密钥：",
    "keys.signInRequired": "登录后即可签发 cp_live_ 专用 API Key。",
    "log.empty": "暂无下载记录。",
    "log.inline": "内联输出",
    "log.permanent": "永久",
    "error.ssrfBlocked": "安全拦截：禁止访问内网、回环或云元数据地址。",
    "error.turnstile": "人机验证未通过，请重试。",
    "error.rateLimited": "请求过于频繁，请稍后再试。",
    "error.insufficientCredits": "当前可用额度不足，无法拉取该画质。",
    "error.insufficientCreditsGuest": "今日 1 点访客额度已用完，登录后每日享 2 点额度与 1080p。",
    "error.ctaSignIn": "立即登录 →",
    "error.ctaMissions": "去解锁额度 →",
    "error.qualityLocked": "当前账号等级暂不支持该画质，请登录或完成任务解锁。",
    "error.noSubtitles": "未检测到可用字幕或听译轨道。",
    "error.generic": "操作失败，请检查链接后重试。",
  },
  ja: {
    "nav.agent": "Agent 連携",
    "nav.signIn": "ログイン",
    "nav.light": "ライト",
    "nav.dark": "ダーク",
    "nav.switchToLight": "ライトモードに切替",
    "nav.switchToDark": "ダークモードに切替",
    "nav.language": "言語",
    "nav.langBtn": "日本語",
    "hero.title": "動画をそのまま取得。",
    "hero.subtitle": "URL や共有テキストをページ上のどこにでも貼り付けられます。",
    "input.label": "動画リンクまたは共有テキスト",
    "input.placeholder": "URL または Douyin / Bilibili などの共有テキストを貼り付け…",
    "input.clear": "クリア",
    "input.submit": "解析",
    "stage.auto": "最適なストリームを自動選択しました",
    "mode.video": "動画",
    "mode.audio": "音声のみ",
    "mode.text": "字幕テキスト",
    "mode.quality": "画質 ▾",
    "stage.expiry": "30分後に自動削除",
    "stage.ready": "準備完了 · 30分後に自動削除",
    "stage.copied": "直リンクをコピーしました",
    "stage.copy": "リンクをコピー",
    "stage.delete": "削除",
    "stage.details": "詳細",
    "stage.sourceLink": "元リンク",
    "stage.streamCap720p": "未ログイン時は最大 720p",
    "stage.subtitlesAvailable": "字幕あり",
    "stage.freeBadge": "無料",
    "cta.download": "ダウンロード",
    "cta.pulling": "取得中",
    "cta.save": "保存",
    "cta.saved": "保存済み",
    "footer.skill": "MCP と Skill",
    "footer.note": "一時ファイルは 30 分後に自動削除されます · 商標は各権利者に帰属します",
    "modal.close": "閉じる",
    "auth.title": "Cinepull にログイン",
    "auth.guestSub": "ゲスト · 1日1クレジット · 最大 720p",
    "auth.github": "GitHub で続ける",
    "auth.google": "Google で続ける",
    "auth.or": "またはメールでログイン",
    "auth.email": "メールアドレス",
    "auth.password": "パスワード",
    "auth.passPlaceholder": "8文字以上",
    "auth.emailBtn": "メールでログイン",
    "auth.note":
      "Better Auth により 7 日間のセッションを保持し、AI エージェント用 API キーの発行やミッション達成で 4K UHD を無料解放できます。",
    "auth.unlimited": "無制限",
    "tier.colState": "ステータス",
    "tier.colDaily": "日間枠",
    "tier.colMax": "最大画質",
    "tier.guest": "ゲスト",
    "tier.signed": "ログイン済み",
    "tier.starred": "3種 Star 達成",
    "tab.missions": "ミッション",
    "tab.agent": "Agent & API",
    "tab.logs": "履歴",
    "auth.signOut": "ログアウト",
    "m1.title": "GitHub アカウントを連携",
    "m1.desc": "1日2クレジット · 1080p ダウンロード＆API キー",
    "m1.status": "連携済み",
    "m2.title": "GitHub で {repo} に Star",
    "m2.desc": "確認後に +1 ボーナスクレジット",
    "m2.btn": "Star を確認 →",
    "m2.done": "確認済み",
    "m2.verifying": "確認中…",
    "m4.title": "上記 3 つの Star ミッションを完了",
    "m4.desc": "4K UHD を永久解放 · 追加 +1 · 1日6枠 · 2×並列",
    "m4.unlockBtn": "4K を解放 →",
    "m4.done": "解放済み",
    "m4.prereq": "先に 3 つの GitHub リポジトリすべてに Star してください。",
    copy: "コピー",
    copied: "コピー済み",
    "log.source": "取得元",
    "log.target": "対象",
    "log.credits": "消費",
    "log.retention": "保持期限",
    cr: "pt",
    creditsUnit: "クレジット",
    unlocked: "解放済み",

    // Extended runtime UI strings
    "stage.probing": "解析中",
    "stage.starting": "開始中",
    "stage.untitled": "無題のメディア",
    "stage.noOptions": "このモードで利用できる形式がありません",
    "stage.expired": "期限切れ",
    "stage.readyPrefix": "準備完了 · ",
    "stage.autoDeletesPrefix": "自動削除まで ",
    "auth.selfHostSub": "セルフホストモード · 無制限 · 4K UHD",
    "auth.name": "表示名",
    "auth.namePlaceholder": "お名前を入力",
    "auth.signUpBtn": "メールで新規登録",
    "auth.switchToSignUp": "アカウントをお持ちでないですか？ 新規登録",
    "auth.switchToSignIn": "すでにアカウントをお持ちですか？ ログイン",
    "auth.checkEmail":
      "アカウントを作成しました。メール内の確認リンクをクリックしてからログインしてください。",
    "auth.oauthUnavailable": "このサーバーでは対象の OAuth プロバイダーが設定されていません。",
    "auth.invalidCreds": "ログインに失敗しました。メール・パスワード・認証状態をご確認ください。",
    "auth.firetableId": "FireTable で続ける",
    "auth.completing": "ログインを完了しています…",
    "auth.completeDone": "ログインしました。このウィンドウは閉じて構いません。",
    "auth.completeFailed": "ログインがキャンセルされたか失敗しました。もう一度お試しください。",
    "m1.connectBtn": "GitHub を連携 →",
    "m1.notLinked":
      "GitHub が未連携です。ここをクリックして FireTable Auth で連携してから確認してください。",
    "m1.logtoReauth": "Star を確認するため、FireTable の GitHub ログインで再認証してください。",
    "m1.logtoDesc": "GitHub リポジトリの Star 確認に使用",
    "m1.unavailable": "サーバー未設定",
    "m2.notStarred":
      "{repo} の Star が確認できません。先に GitHub で Star してから確認してください。",
    "m2.openRepoBtn": "GitHub で Star →",
    "m2.rewardQuality": "4K UHD",
    "m2.rewardBonus": "+1 クレジット",
    "m2.rewardDaily": "6 pt / 日",
    "m4.rewardBonus": "+1 クレジット",
    "ent.credits": "残りクレジット",
    "ent.maxQuality": "最大画質",
    "ent.dailyPlan": "日間上限",
    "ent.perDay": "pt / 日",
    "ent.parallel": "並列",
    "q.unlockSignIn": "要ログイン",
    "q.unlockStar": "Starで解放",
    "keys.namePlaceholder": "キー名（例: Claude Desktop）",
    "keys.create": "キーを作成",
    "keys.creating": "作成中…",
    "keys.revoke": "失効",
    "keys.empty": "API キーはまだありません。作成すると MCP や CLI から接続できます。",
    "keys.createdNotice": "このキーは一度しか表示されません。今すぐ安全な場所に保存してください。",
    "keys.agentPromptLabel": "任意の AI Agent 用プロンプトをコピー（自動設定）",
    "keys.agentPromptTemplateNotice":
      "汎用テンプレートをコピーし、<YOUR_API_KEY> を保存済みのキーに置き換えることもできます：",
    "keys.signInRequired": "ログインすると専用の cp_live_ API キーを発行できます。",
    "log.empty": "最近のダウンロード履歴はありません。",
    "log.inline": "インライン",
    "log.permanent": "無期限",
    "error.ssrfBlocked":
      "アクセス拒否：ローカルやプライベートネットワークのアドレスは指定できません。",
    "error.turnstile": "人間確認に失敗しました。もう一度お試しください。",
    "error.rateLimited": "リクエストが集中しています。しばらく待ってから再試行してください。",
    "error.insufficientCredits": "この画質を取得するためのクレジットが不足しています。",
    "error.insufficientCreditsGuest":
      "ゲストの日間上限（1日1回）に達しました。ログインすると1日2クレジット・1080p を利用できます。",
    "error.ctaSignIn": "ログイン →",
    "error.ctaMissions": "枠を増やす →",
    "error.qualityLocked":
      "この画質は上位ティア限定です。ログインまたはミッション完了で解放してください。",
    "error.noSubtitles": "このメディアには字幕または文字起こしトラックが見つかりませんでした。",
    "error.generic": "リクエストに失敗しました。リンクを確認して再試行してください。",
  },
  ko: {
    "nav.agent": "Agent 연동",
    "nav.signIn": "로그인",
    "nav.light": "라이트",
    "nav.dark": "다크",
    "nav.switchToLight": "라이트 모드로 전환",
    "nav.switchToDark": "다크 모드로 전환",
    "nav.language": "언어",
    "nav.langBtn": "한국어",
    "hero.title": "원하는 영상을 바로.",
    "hero.subtitle": "URL이나 공유 문구를 페이지 어디서나 붙여넣으세요.",
    "input.label": "영상 링크 또는 공유 텍스트",
    "input.placeholder": "URL 또는 Douyin / Bilibili 공유 문구를 붙여넣기…",
    "input.clear": "지우기",
    "input.submit": "불러오기",
    "stage.auto": "최적의 화질을 자동으로 선택했습니다",
    "mode.video": "영상",
    "mode.audio": "오디오만",
    "mode.text": "자막",
    "mode.quality": "화질 ▾",
    "stage.expiry": "30분 후 자동 삭제",
    "stage.ready": "준비 완료 · 30분 후 자동 삭제",
    "stage.copied": "직접 링크가 복사되었습니다",
    "stage.copy": "링크 복사",
    "stage.delete": "삭제",
    "stage.details": "상세 정보",
    "stage.sourceLink": "원본",
    "stage.streamCap720p": "비로그인 스트림 최대 720p",
    "stage.subtitlesAvailable": "자막 포함",
    "stage.freeBadge": "무료",
    "cta.download": "다운로드",
    "cta.pulling": "가져오는 중",
    "cta.save": "저장",
    "cta.saved": "저장됨",
    "footer.skill": "MCP 및 Skill",
    "footer.note": "임시 파일은 30분 후 자동 삭제됩니다 · 상표권은 각 소유자에게 있습니다",
    "modal.close": "닫기",
    "auth.title": "Cinepull 로그인",
    "auth.guestSub": "게스트 · 일일 1크레딧 · 최대 720p",
    "auth.github": "GitHub로 계속하기",
    "auth.google": "Google로 계속하기",
    "auth.or": "또는 이메일로 로그인",
    "auth.email": "이메일",
    "auth.password": "비밀번호",
    "auth.passPlaceholder": "최소 8자 이상",
    "auth.emailBtn": "이메일로 로그인",
    "auth.note":
      "Better Auth 기반 7일 세션을 유지하며 AI 에이전트용 API 키 발급 및 미션 완료로 4K UHD를 무료로 해제할 수 있습니다.",
    "auth.unlimited": "무제한",
    "tier.colState": "등급",
    "tier.colDaily": "일일 한도",
    "tier.colMax": "최대 화질",
    "tier.guest": "게스트",
    "tier.signed": "로그인됨",
    "tier.starred": "3개 Star 달성",
    "tab.missions": "미션",
    "tab.agent": "Agent & API",
    "tab.logs": "기록",
    "auth.signOut": "로그아웃",
    "m1.title": "GitHub 계정 연결",
    "m1.desc": "일일 2크레딧 · 1080p 다운로드 및 API 키",
    "m1.status": "인증됨",
    "m2.title": "GitHub에서 {repo} Star",
    "m2.desc": "확인 시 +1 보너스 크레딧",
    "m2.btn": "Star 확인 →",
    "m2.done": "확인됨",
    "m2.verifying": "확인 중…",
    "m4.title": "위 3개 Star 미션 모두 완료",
    "m4.desc": "4K UHD 영구 해제 · 추가 +1 · 일일 6한도 · 2×동시",
    "m4.unlockBtn": "4K 해제 →",
    "m4.done": "해제됨",
    "m4.prereq": "먼저 위 3개 GitHub 저장소에 모두 Star를 눌러 주세요.",
    copy: "복사",
    copied: "복사됨",
    "log.source": "출처",
    "log.target": "대상",
    "log.credits": "크레딧",
    "log.retention": "보관 기간",
    cr: "cr",
    creditsUnit: "크레딧",
    unlocked: "해제됨",

    // Extended runtime UI strings
    "stage.probing": "분석 중",
    "stage.starting": "시작 중",
    "stage.untitled": "제목 없는 미디어",
    "stage.noOptions": "이 모드에서 사용할 수 있는 포맷이 없습니다",
    "stage.expired": "만료됨",
    "stage.readyPrefix": "준비 완료 · ",
    "stage.autoDeletesPrefix": "자동 삭제까지 ",
    "auth.selfHostSub": "셀프 호스트 · 무제한 · 4K UHD",
    "auth.name": "이름",
    "auth.namePlaceholder": "이름 입력",
    "auth.signUpBtn": "이메일로 회원가입",
    "auth.switchToSignUp": "계정이 없으신가요? 회원가입",
    "auth.switchToSignIn": "이미 계정이 있으신가요? 로그인",
    "auth.checkEmail": "계정이 생성되었습니다. 받은 편지함에서 인증 링크를 확인한 뒤 로그인하세요.",
    "auth.oauthUnavailable": "이 서버에 해당 OAuth 공급자가 설정되어 있지 않습니다.",
    "auth.invalidCreds": "로그인에 실패했습니다. 이메일, 비밀번호 또는 인증 상태를 확인하세요.",
    "auth.firetableId": "FireTable로 계속하기",
    "auth.completing": "로그인을 완료하는 중…",
    "auth.completeDone": "로그인되었습니다. 이 창을 닫아도 됩니다.",
    "auth.completeFailed": "로그인이 취소되었거나 실패했습니다. 다시 시도해 주세요.",
    "m1.connectBtn": "GitHub 연결 →",
    "m1.notLinked":
      "GitHub 계정이 아직 연결되지 않았습니다. 여기를 눌러 FireTable Auth에서 연결한 뒤 확인하세요.",
    "m1.logtoReauth": "저장소 Star를 확인하려면 FireTable의 GitHub 로그인으로 다시 인증해 주세요.",
    "m1.logtoDesc": "GitHub 저장소 Star 확인 전용",
    "m1.unavailable": "서버 미설정",
    "m2.notStarred":
      "{repo}의 Star가 확인되지 않았습니다. 먼저 GitHub에서 Star를 누른 뒤 확인하세요.",
    "m2.openRepoBtn": "GitHub에서 Star →",
    "m2.rewardQuality": "4K UHD",
    "m2.rewardBonus": "+1 크레딧",
    "m2.rewardDaily": "6 pt / 일",
    "m4.rewardBonus": "+1 크레딧",
    "ent.credits": "보유 크레딧",
    "ent.maxQuality": "최대 화질",
    "ent.dailyPlan": "일일 한도",
    "ent.perDay": "pt / 일",
    "ent.parallel": "동시",
    "q.unlockSignIn": "로그인 필요",
    "q.unlockStar": "Star 필요",
    "keys.namePlaceholder": "키 이름 (예: Claude Desktop)",
    "keys.create": "키 생성",
    "keys.creating": "생성 중…",
    "keys.revoke": "폐기",
    "keys.empty": "아직 API 키가 없습니다. 키를 생성해 MCP 및 CLI 클라이언트를 연결하세요.",
    "keys.createdNotice": "이 키는 한 번만 표시됩니다. 지금 바로 복사해 안전하게 보관하세요.",
    "keys.agentPromptLabel": "모든 AI Agent용 프롬프트 복사 (자동 설정)",
    "keys.agentPromptTemplateNotice":
      "범용 설정 템플릿을 복사해 <YOUR_API_KEY>를 저장한 키로 바꿔 사용할 수도 있습니다:",
    "keys.signInRequired": "로그인하면 전용 cp_live_ API 키를 발급받을 수 있습니다.",
    "log.empty": "최근 다운로드 기록이 없습니다.",
    "log.inline": "인라인",
    "log.permanent": "영구",
    "error.ssrfBlocked":
      "차단된 URL: 사설망, 루프백 또는 메타데이터 네트워크 주소는 허용되지 않습니다.",
    "error.turnstile": "보안 확인에 실패했습니다. 다시 시도해 주세요.",
    "error.rateLimited": "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
    "error.insufficientCredits": "이 화질을 다운로드할 일일 또는 보너스 크레딧이 부족합니다.",
    "error.insufficientCreditsGuest":
      "게스트 일일 한도(1회)를 모두 사용했습니다. 로그인하면 일일 2크레딧과 1080p를 이용할 수 있습니다.",
    "error.ctaSignIn": "로그인 →",
    "error.ctaMissions": "한도 늘리기 →",
    "error.qualityLocked": "상위 등급이 필요한 화질입니다. 로그인하거나 미션을 완료해 해제하세요.",
    "error.noSubtitles": "이 미디어에서 사용 가능한 자막을 찾지 못했습니다.",
    "error.generic": "요청에 실패했습니다. 링크를 확인하고 다시 시도해 주세요.",
  },
};

export function translate(lang: Lang, key: I18nKey): string {
  return I18N_DICTIONARY[lang]?.[key] ?? EN_DICTIONARY[key] ?? key;
}

export function formatRemainingCountdown(expiresAtIso: string | null | undefined): {
  expired: boolean;
  label: string;
} {
  if (!expiresAtIso) {
    return { expired: false, label: "30m" };
  }
  const targetMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(targetMs)) {
    return { expired: false, label: "30m" };
  }
  const diffSec = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
  if (diffSec <= 0) {
    return { expired: true, label: "0m" };
  }
  const hours = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (hours === 0) {
    return { expired: false, label: `${mins}m` };
  }
  return { expired: false, label: `${hours}h ${mins}m` };
}

export function formatTtlText(
  lang: Lang,
  expiresAtIso: string | null | undefined,
  isReady: boolean,
): string {
  if (!expiresAtIso) {
    return isReady ? translate(lang, "stage.ready") : translate(lang, "stage.expiry");
  }
  const { expired, label } = formatRemainingCountdown(expiresAtIso);
  if (expired) {
    return translate(lang, "stage.expired");
  }
  if (lang === "zh-CN") {
    return isReady ? `已就绪 · ${label} 后自动销毁` : `${label} 后自动销毁`;
  }
  if (lang === "ja") {
    return isReady ? `準備完了 · ${label} 後に自動削除` : `${label} 後に自動削除`;
  }
  if (lang === "ko") {
    return isReady ? `준비 완료 · ${label} 후 자동 삭제` : `${label} 후 자동 삭제`;
  }
  return isReady ? `Ready · Auto-deletes in ${label}` : `Auto-deletes in ${label}`;
}

export function mapApiErrorToMessage(
  lang: Lang,
  code: string | undefined,
  fallbackMessage?: string,
): string {
  switch (code) {
    case "SSRF_BLOCKED":
      return translate(lang, "error.ssrfBlocked");
    case "TURNSTILE_FAILED":
      return translate(lang, "error.turnstile");
    case "RATE_LIMITED":
      return translate(lang, "error.rateLimited");
    case "INSUFFICIENT_CREDITS":
      return translate(lang, "error.insufficientCredits");
    case "QUALITY_NOT_ALLOWED":
      return translate(lang, "error.qualityLocked");
    case "NO_SUBTITLES":
      return translate(lang, "error.noSubtitles");
    default:
      return fallbackMessage || translate(lang, "error.generic");
  }
}
