"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Activity,
  AudioLines,
  BarChart3,
  BellOff,
  BellRing,
  Bot,
  Brain,
  Briefcase,
  ChevronRight,
  Clock3,
  Coins,
  Cpu,
  ExternalLink,
  Flame,
  History,
  Lock,
  Moon,
  Phone,
  PhoneCall,
  PhoneIncoming,
  PhoneMissed,
  PhoneOff,
  Radio,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Sun,
  Timer,
  TriangleAlert,
  UserCheck,
  Users,
  Volume2,
  VolumeX,
} from "lucide-react";
import {
  AudioEqualizer,
  LineCard,
  SignalRadar,
  callStatusMeta,
  formatDateTime,
  formatDuration,
  formatPhone,
  formatSeconds,
  lineStatusLabel,
  lineTone,
} from "@/components/LineCard";
import { AnalyticsWorkspace } from "@/components/AnalyticsWorkspace";
import { AuthControls } from "@/components/AuthControls";
import type { AuthState } from "@/components/AuthControls";
import { BrainWorkspace } from "@/components/BrainWorkspace";
import { CallQaDrawer, formatScore, scoreTone, sentimentMeta } from "@/components/CallQaDrawer";
import { CallShieldPanel } from "@/components/CallShieldPanel";
import { CallbackAlertPanel, CallbackTicketList } from "@/components/CallbackAlertPanel";
import { CrmWorkspace } from "@/components/CrmWorkspace";
import { JeadInfoRequestPanel } from "@/components/JeadInfoRequestPanel";
import { AudioBridge } from "@/lib/audio-bridge";
import {
  sendBrowserTicketNotification,
  speakTicketAlert,
  stopTicketSpeech,
} from "@/lib/voice-alert";
import { languageShortLabel } from "@/types/sip";
import type { AiVoiceMode, CallHistoryEntry, CallLogEntry, CallerRecord, ConsoleState, CrmState, CrmTicket, SipLine, TtsProvider } from "@/types/sip";

const INITIAL_STATE: ConsoleState = {
  trunk: {
    status: "connecting",
    host: "",
    ip: null,
    port: 5060,
    user: "",
    lastRegisterAt: null,
    expires: 120,
    error: null,
  },
  autoAnswerAi: true,
  aiVoiceMode: "jarvis",
  ttsProvider: "elevenlabs",
  ttsSwitching: false,
  ttsTargetProvider: null,
  ttsAvailable: {
    elevenlabs: true,
    omnivoice: true,
    omnivoiceLoaded: false,
    quotaFallbackActive: false,
  },
  geminiLiveAvailable: false,
  geminiLiveModel: "gemini-4-live",
  jarvisUrl: "http://127.0.0.1:7861",
  activeAudioLine: null,
  unlimitedLines: true,
  maxLines: 0,
  lines: Array.from({ length: 5 }, (_, i) => ({
    lineId: i + 1,
    state: "idle",
    direction: null,
    remoteNumber: "",
    remoteName: "",
    startedAt: null,
    connectedAt: null,
    muted: false,
    held: false,
    aiActive: false,
    aiTranscript: "",
    callerTotalCalls: 0,
    callerHasHistory: false,
    sessionId: null,
  })),
  history: [],
  callers: [],
  callLogs: [],
  crm: {
    customers: [],
    tickets: [],
    stats: { totalCustomers: 0, vipOrRisk: 0, openTickets: 0, urgentTickets: 0, avgCsat: null },
  },
};

type RightTab = "callbacks" | "qa" | "callers" | "history";
type MainView = "console" | "crm" | "analytics" | "brain";

export default function ConsolePage() {
  const [theme, setTheme] = useState<"dark" | "light">("light");
  const [activeView, setActiveView] = useState<MainView>("console");
  const [crmFocusPhone, setCrmFocusPhone] = useState<string | null>(null);
  const [crmSubTab, setCrmSubTab] = useState<"customers" | "tickets">("customers");
  const [voiceAlertEnabled, setVoiceAlertEnabled] = useState(true);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [state, setState] = useState<ConsoleState>(INITIAL_STATE);
  const [wsConnected, setWsConnected] = useState(false);
  const [audioReady, setAudioReady] = useState(false);
  const [micWarning, setMicWarning] = useState<string | null>(null);
  const [selectedCallerPhone, setSelectedCallerPhone] = useState<string | null>(null);
  const [selectedLogId, setSelectedLogId] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<RightTab>("qa");
  const [toast, setToast] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [auth, setAuth] = useState<AuthState>({
    loaded: false,
    authenticated: false,
    isAdmin: false,
    email: null,
    name: null,
    picture: null,
    googleClientId: "",
  });
  const [wsReadOnly, setWsReadOnly] = useState(true);
  const [wsEpoch, setWsEpoch] = useState(0);
  const [wsLatencyMs, setWsLatencyMs] = useState<number | null>(null);
  const [syncVersion, setSyncVersion] = useState(0);
  const [reregistering, setReregistering] = useState(false);
  const [meters, setMeters] = useState<Record<number, { in: number; out: number }>>({});

  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<AudioBridge | null>(null);
  const isDark = theme === "dark";
  const isReadOnly = !auth.isAdmin || wsReadOnly;
  const voiceAlertEnabledRef = useRef(voiceAlertEnabled);
  const isReadOnlyRef = useRef(isReadOnly);
  const authRef = useRef(auth);
  const lastDataSigRef = useRef("");
  const pendingSpokenTicketRef = useRef<CrmTicket | null>(null);
  const repeatCountsRef = useRef<Map<string, number>>(new Map());
  const linesRef = useRef<SipLine[]>(state.lines);
  const activeAudioLineRef = useRef<number | null>(state.activeAudioLine);

  useEffect(() => {
    linesRef.current = state.lines;
    activeAudioLineRef.current = state.activeAudioLine;
  }, [state.lines, state.activeAudioLine]);

  useEffect(() => {
    voiceAlertEnabledRef.current = voiceAlertEnabled;
  }, [voiceAlertEnabled]);

  useEffect(() => {
    isReadOnlyRef.current = isReadOnly;
  }, [isReadOnly]);

  useEffect(() => {
    authRef.current = auth;
  }, [auth]);

  const announceCallbackTicket = useCallback((ticket: CrmTicket, isManual = false) => {
    if (!isManual && !voiceAlertEnabledRef.current) return;
    const audioOk = audioRef.current?.playTicketAlertChime() ?? false;
    window.setTimeout(() => {
      const spokeOk = speakTicketAlert(ticket, isReadOnlyRef.current, () => {
        pendingSpokenTicketRef.current = ticket;
        setAudioBlocked(true);
      });
      if (!audioOk && !spokeOk) {
        pendingSpokenTicketRef.current = ticket;
        setAudioBlocked(true);
      } else {
        setAudioBlocked(false);
      }
    }, 380);
    if (!isManual) {
      sendBrowserTicketNotification(ticket, isReadOnlyRef.current);
    }
  }, []);

  const refreshAuth = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/me", { cache: "no-store" });
      const data = await res.json();
      const nextAdmin = Boolean(data.isAdmin);
      const nextAuthed = Boolean(data.authenticated);
      const prev = authRef.current;
      const changed = prev.loaded && (prev.isAdmin !== nextAdmin || prev.authenticated !== nextAuthed);
      setAuth({
        loaded: true,
        authenticated: nextAuthed,
        isAdmin: nextAdmin,
        email: data.email || null,
        name: data.name || null,
        picture: data.picture || null,
        googleClientId: data.googleClientId || "",
      });
      if (changed) {
        setWsEpoch((v) => v + 1);
      }
    } catch {
      setAuth((prev) => ({ ...prev, loaded: true }));
    }
  }, []);

  useEffect(() => {
    void refreshAuth();
  }, [refreshAuth]);

  const handleGoogleCredential = useCallback(async (credential: string) => {
    try {
      const res = await fetch("/api/auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setToast(data.error || "เข้าสู่ระบบด้วย Google ไม่สำเร็จ");
        return;
      }
      setAuth((prev) => ({
        ...prev,
        loaded: true,
        authenticated: Boolean(data.authenticated),
        isAdmin: Boolean(data.isAdmin),
        email: data.email || null,
        name: data.name || null,
        picture: data.picture || null,
      }));
      setToast(data.message || (data.isAdmin ? "เข้าสู่ระบบผู้ดูแลสำเร็จ" : "เข้าสู่ระบบในโหมดผู้ชม"));
      setWsEpoch((v) => v + 1);
    } catch {
      setToast("ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ยืนยันตัวตนได้");
    }
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {}
    setAuth((prev) => ({
      ...prev,
      loaded: true,
      authenticated: false,
      isAdmin: false,
      email: null,
      name: null,
      picture: null,
    }));
    setWsReadOnly(true);
    setState(INITIAL_STATE);
    setMeters({});
    setSelectedLogId(null);
    setSelectedCallerPhone(null);
    setCrmFocusPhone(null);
    setAudioReady(false);
    setMicWarning(null);
    stopTicketSpeech();
    void audioRef.current?.disableAudio();
    audioRef.current?.stopRingtone();
    setToast("ออกจากระบบแล้ว — สลับกลับเป็นโหมดผู้ชม (ปกปิดข้อมูลที่เป็นความลับ)");
    setWsEpoch((v) => v + 1);
  }, []);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("yalecom-theme");
      if (saved === "light" || saved === "dark") setTheme(saved);
      const savedVoice = localStorage.getItem("bc-cc-ticket-voice-alert");
      if (savedVoice === "false") setVoiceAlertEnabled(false);
    } catch {}
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === "yalecom-theme" && (ev.newValue === "light" || ev.newValue === "dark")) {
        setTheme(ev.newValue);
      } else if (ev.key === "bc-cc-ticket-voice-alert" && ev.newValue !== null) {
        const nextEnabled = ev.newValue !== "false";
        setVoiceAlertEnabled(nextEnabled);
        if (!nextEnabled) {
          stopTicketSpeech();
          pendingSpokenTicketRef.current = null;
        }
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    const unlock = () => {
      audioRef.current?.unlockOutputOnly();
      const pending = pendingSpokenTicketRef.current;
      if (pending) {
        pendingSpokenTicketRef.current = null;
        announceCallbackTicket(pending, true);
      }
    };
    window.addEventListener("pointerdown", unlock, { once: true });
    window.addEventListener("keydown", unlock, { once: true });
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, [announceCallbackTicket]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      try {
        localStorage.setItem("yalecom-theme", next);
      } catch {}
      return next;
    });
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const bridge = new AudioBridge();
    audioRef.current = bridge;

    bridge.setSender((lineId, pcmu) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const frame = new Uint8Array(1 + pcmu.length);
      frame[0] = lineId & 0xff;
      frame.set(pcmu, 1);
      ws.send(frame);
    });

    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let watchdogTimer: ReturnType<typeof setInterval> | null = null;
    let lastActivityAt = Date.now();
    let unmounted = false;

    const connect = () => {
      if (unmounted) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/sip`);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        lastActivityAt = Date.now();
        setWsConnected(true);
        if (authRef.current.loaded) {
          void refreshAuth();
        }
        try {
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        } catch {}
      };
      ws.onclose = () => {
        setWsConnected(false);
        setWsLatencyMs(null);
        setMeters({});
        if (!unmounted) reconnectTimer = setTimeout(connect, 900);
      };
      ws.onerror = () => {
        try { ws.close(); } catch {}
      };

      ws.onmessage = (ev) => {
        lastActivityAt = Date.now();
        if (ev.data instanceof ArrayBuffer) {
          const bytes = new Uint8Array(ev.data);
          if (bytes.length > 1) {
            const lineId = bytes[0];
            const line = linesRef.current.find((l) => l.lineId === lineId);
            if (line && !line.aiActive && line.state === "connected" && activeAudioLineRef.current === lineId) {
              bridge.playIncomingPcmu(bytes.subarray(1));
            }
          }
          return;
        }
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.type === "state") {
            setState(msg.data);
            setWsReadOnly(msg.readOnly !== false);
            const snap = msg.data as ConsoleState;
            const latestAnalyzed = snap.callLogs?.[0]?.analysis?.analyzedAt || snap.callLogs?.[0]?.sessionId || "";
            const sig = `${snap.callLogs?.length || 0}:${snap.crm?.tickets?.length || 0}:${snap.crm?.customers?.length || 0}:${latestAnalyzed}`;
            if (lastDataSigRef.current && lastDataSigRef.current !== sig) {
              setSyncVersion((v) => v + 1);
            }
            lastDataSigRef.current = sig;
          } else if (msg.type === "meter") {
            setMeters(msg.levels || {});
          } else if (msg.type === "pong" && typeof msg.ts === "number") {
            setWsLatencyMs(Math.max(1, Date.now() - msg.ts));
          } else if (msg.type === "data_sync") {
            setSyncVersion((v) => v + 1);
          } else if (msg.type === "admin_action" && msg.message) {
            setToast(String(msg.message));
          } else if (msg.type === "callback_ticket" && msg.ticket) {
            const ticket = msg.ticket as CrmTicket;
            const merged = Math.max(1, Number(ticket.mergedCount || 1));
            repeatCountsRef.current.delete(ticket.id);
            setToast(
              merged > 1
                ? `อัปเดตเคสโทรกลับรวม ${merged} ครั้ง (${ticket.id})`
                : `แจ้งเตือนใหม่: ลูกค้าขอให้โทรกลับ (${ticket.id})`
            );
            announceCallbackTicket(ticket, false);
            setRightTab("callbacks");
          } else if (msg.type === "error") {
            setToast(msg.message);
          }
        } catch {}
      };
    };

    const forceSyncOrReconnect = () => {
      if (unmounted) return;
      void refreshAuth();
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "sync" }));
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        } catch {}
      } else if (!ws || ws.readyState === WebSocket.CLOSED) {
        connect();
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") forceSyncOrReconnect();
    };
    window.addEventListener("online", forceSyncOrReconnect);
    document.addEventListener("visibilitychange", onVisibility);

    connect();

    pingTimer = setInterval(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        } catch {}
      }
    }, 12000);

    watchdogTimer = setInterval(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && Date.now() - lastActivityAt > 26000) {
        try { ws.close(); } catch {}
      }
    }, 5000);

    return () => {
      unmounted = true;
      window.removeEventListener("online", forceSyncOrReconnect);
      document.removeEventListener("visibilitychange", onVisibility);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (watchdogTimer) clearInterval(watchdogTimer);
      wsRef.current?.close();
      bridge.destroy();
      setAudioReady(false);
      setMicWarning(null);
    };
  }, [wsEpoch, announceCallbackTicket, refreshAuth]);

  useEffect(() => {
    const bridge = audioRef.current;
    if (!bridge) return;
    bridge.stopRingtone();
    if (isReadOnly) {
      bridge.setActiveLine(null);
      return;
    }
    const activeLine = state.lines.find((l) => l.lineId === state.activeAudioLine);
    bridge.setActiveLine(activeLine && !activeLine.aiActive ? activeLine.lineId : null);
  }, [state, isReadOnly]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const activateAudio = useCallback(async (): Promise<boolean> => {
    if (!audioRef.current) return false;
    await audioRef.current.ensureAudio();
    const ready = audioRef.current.isReady;
    const warn = audioRef.current.micError;
    setAudioReady(ready);
    setMicWarning(warn);
    return ready;
  }, []);

  const toggleAudio = useCallback(async () => {
    if (!audioRef.current) return;
    if (audioReady) {
      await audioRef.current.disableAudio();
      setAudioReady(false);
      setMicWarning(null);
      setToast("ปิดเสียงและไมโครโฟนแล้ว");
      return;
    }
    const ok = await activateAudio();
    if (ok && !audioRef.current.micError) {
      setToast("เปิดเสียงและไมโครโฟนแล้ว");
    }
  }, [audioReady, activateAudio]);

  const sendCmd = useCallback(
    (payload: Record<string, unknown>): boolean => {
      if (isReadOnly) {
        setToast("โหมดผู้ชม (ดูได้อย่างเดียว) — กรุณาเข้าสู่ระบบผู้ดูแลด้วย Google");
        return false;
      }
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        setToast("ยังไม่ได้เชื่อมต่อเซิร์ฟเวอร์");
        return false;
      }
      ws.send(JSON.stringify(payload));
      return true;
    },
    [isReadOnly]
  );

  const handleAnswer = useCallback(
    async (lineId: number) => {
      await activateAudio();
      sendCmd({ type: "answer", lineId });
    },
    [activateAudio, sendCmd]
  );

  const handleTakeOverAi = useCallback(
    async (lineId: number) => {
      await activateAudio();
      sendCmd({ type: "takeOverFromAi", lineId });
    },
    [activateAudio, sendCmd]
  );

  const handleSelectAudio = useCallback(
    async (lineId: number | null) => {
      if (lineId === null) {
        if (sendCmd({ type: "setActiveAudioLine", lineId: null })) {
          setToast("ปิดการฟังเสียงสายนี้แล้ว");
        }
        return;
      }
      await activateAudio();
      if (sendCmd({ type: "setActiveAudioLine", lineId })) {
        setToast(`กำลังฟังเสียงคู่สาย ${lineId}`);
      }
    },
    [activateAudio, sendCmd]
  );

  const handleReject = useCallback((lineId: number) => sendCmd({ type: "reject", lineId }), [sendCmd]);
  const handleSwitchAiVoiceMode = useCallback(
    (mode: AiVoiceMode) => {
      if (mode === "gemini_live" && !state.geminiLiveAvailable) {
        setToast("ยังไม่ได้ตั้งค่า GEMINI_LIVE_API_KEY ในระบบ");
        return;
      }
      if ((state.aiVoiceMode || "jarvis") === mode) return;
      if (sendCmd({ type: "setAiVoiceMode", mode })) {
        setToast(
          mode === "gemini_live"
            ? "สลับโหมดเสียง AI เป็น Gemini Live 4 (Full-Duplex) แล้ว — มีผลทันทีกับสายถัดไป"
            : "สลับโหมดเสียง AI เป็น J.A.R.V.I.S (Local STT + DeepSeek) แล้ว — มีผลทันทีกับสายถัดไป"
        );
      }
    },
    [sendCmd, state.aiVoiceMode, state.geminiLiveAvailable]
  );
  const handleSwitchTtsProvider = useCallback(
    (provider: TtsProvider) => {
      if (state.ttsSwitching) {
        setToast("กำลังสลับเสียงพูด AI อยู่ รอสักครู่นะครับ");
        return;
      }
      if (provider === "elevenlabs" && state.ttsAvailable?.elevenlabs === false) {
        setToast("ตอนนี้ใช้ ElevenLabs ไม่ได้ (โควตาหมดหรือยังไม่ได้ตั้งค่า API Key) — ใช้ Local Model แทนได้");
        return;
      }
      if ((state.ttsProvider || "elevenlabs") === provider) return;
      if (sendCmd({ type: "setTtsProvider", provider })) {
        if (provider === "omnivoice") {
          setToast(
            state.ttsAvailable?.omnivoiceLoaded
              ? "สลับเสียงพูด AI เป็น Local Model (OmniVoice Thai) แล้ว — ใช้ GPU ในเครื่อง ไม่มีค่าใช้จ่ายต่อนาที"
              : "กำลังโหลดโมเดล OmniVoice ในเครื่องสักครู่ พอโหลดเสร็จจะพูดด้วยเสียง Local ทันที"
          );
        } else {
          setToast("สลับเสียงพูด AI เป็น ElevenLabs (เสียงบนคลาวด์) แล้ว — มีผลกับประโยคถัดไป");
        }
      }
    },
    [sendCmd, state.ttsProvider, state.ttsSwitching, state.ttsAvailable]
  );
  const handleReanalyze = useCallback(
    (phone: string, sessionId: string) => sendCmd({ type: "reanalyze", phone, sessionId }),
    [sendCmd]
  );
  const handleAcknowledgeTicket = useCallback(
    (id: string) => {
      stopTicketSpeech();
      if (sendCmd({ type: "crmAcknowledgeTicket", id })) {
        setToast("บันทึกรับทราบเคสแล้ว");
      }
    },
    [sendCmd]
  );
  const handleCloseTicket = useCallback(
    (id: string) => {
      stopTicketSpeech();
      if (sendCmd({ type: "crmCloseTicket", id })) {
        setToast("ปิด Ticket (พนักงานรับรู้แล้ว) เรียบร้อย");
      }
    },
    [sendCmd]
  );
  const handleReplayTicketVoice = useCallback(
    (ticket: CrmTicket) => {
      audioRef.current?.unlockOutputOnly();
      announceCallbackTicket(ticket, true);
    },
    [announceCallbackTicket]
  );
  const handleUnlockAudio = useCallback(() => {
    audioRef.current?.unlockOutputOnly();
    const pending = pendingSpokenTicketRef.current;
    pendingSpokenTicketRef.current = null;
    setAudioBlocked(false);
    if (pending) {
      announceCallbackTicket(pending, true);
    } else if (state.crm?.tickets) {
      const firstPending = state.crm.tickets.find(
        (t) => t.source === "ai_callback" && t.status !== "closed" && t.status !== "resolved"
      );
      if (firstPending) announceCallbackTicket(firstPending, true);
    }
  }, [announceCallbackTicket, state.crm?.tickets]);
  const handleOpenCrmTickets = useCallback(() => {
    setCrmSubTab("tickets");
    setActiveView("crm");
  }, []);
  const toggleVoiceAlert = useCallback(() => {
    const next = !voiceAlertEnabled;
    setVoiceAlertEnabled(next);
    try {
      localStorage.setItem("bc-cc-ticket-voice-alert", String(next));
    } catch {}
    if (next) {
      audioRef.current?.unlockOutputOnly();
      setAudioBlocked(false);
      if (typeof window !== "undefined" && "Notification" in window && Notification.permission === "default") {
        void Notification.requestPermission().catch(() => {});
      }
      setToast("เปิดเสียงเตือนและเสียงพูด Ticket แล้ว");
    } else {
      stopTicketSpeech();
      pendingSpokenTicketRef.current = null;
      setToast("ปิดเสียงเตือน Ticket ชั่วคราว");
    }
  }, [voiceAlertEnabled]);
  const openQaLog = useCallback(
    (sessionId: string) => {
      if (!sessionId) return;
      const inLogs = (state.callLogs || []).some((l) => l.sessionId === sessionId);
      const inCallers = (state.callers || []).some((c) => c.sessions.some((s) => s.id === sessionId));
      if (!inLogs && !inCallers) {
        setToast("ไม่พบบันทึกสายนี้ในประวัติล่าสุด");
        return;
      }
      setSelectedLogId(sessionId);
    },
    [state.callLogs, state.callers]
  );
  const closeDrawer = useCallback(() => setSelectedLogId(null), []);
  const viewCaller = useCallback((phone: string) => {
    setSelectedCallerPhone(phone);
    setRightTab("callers");
  }, []);

  const callers: CallerRecord[] = state.callers || [];
  const callLogs: CallLogEntry[] = state.callLogs || [];
  const callbackTickets = useMemo(
    () => (state.crm?.tickets || []).filter((t) => t.source === "ai_callback"),
    [state.crm?.tickets]
  );
  const pendingCallbacks = useMemo(
    () => callbackTickets.filter((t) => t.status !== "closed" && t.status !== "resolved"),
    [callbackTickets]
  );
  const unackCallbacks = useMemo(
    () => pendingCallbacks.filter((t) => t.status === "open" && !t.acknowledgedAt),
    [pendingCallbacks]
  );

  useEffect(() => {
    if (unackCallbacks.length === 0) {
      stopTicketSpeech();
      return;
    }
    if (!voiceAlertEnabled) return;
    const timer = setInterval(() => {
      const latest = unackCallbacks[0];
      if (!latest) return;
      const count = repeatCountsRef.current.get(latest.id) || 0;
      if (count >= 3) return;
      repeatCountsRef.current.set(latest.id, count + 1);
      announceCallbackTicket(latest, false);
    }, 45_000);
    return () => clearInterval(timer);
  }, [unackCallbacks, voiceAlertEnabled, announceCallbackTicket]);
  const activeCallerRecord = useMemo(() => {
    if (selectedCallerPhone) {
      return callers.find((c) => c.phone === selectedCallerPhone) || callers[0] || null;
    }
    return callers[0] || null;
  }, [callers, selectedCallerPhone]);
  // Looked up from live state so the drawer refreshes when DeepSeek analysis finishes
  const selectedLog = useMemo(() => {
    if (!selectedLogId) return null;
    const direct = callLogs.find((l) => l.sessionId === selectedLogId);
    if (direct) return direct;
    for (const c of callers) {
      const sess = c.sessions.find((s) => s.id === selectedLogId);
      if (sess) {
        return {
          phone: c.phone,
          callerTotalCalls: c.totalCalls,
          sessionId: sess.id,
          startedAt: sess.startedAt,
          endedAt: sess.endedAt,
          durationSec: sess.durationSec ?? 0,
          status: sess.status || "answered",
          direction: sess.direction,
          aiEngine: sess.aiEngine,
          messages: sess.messages,
          hasRecording: sess.hasRecording,
          recordingDurationSec: sess.recordingDurationSec,
          analysisStatus: sess.analysisStatus || "idle",
          analysis: sess.analysis ?? null,
          cost: sess.cost ?? null,
        } satisfies CallLogEntry;
      }
    }
    return null;
  }, [callLogs, callers, selectedLogId]);

  const busyCount = useMemo(() => state.lines.filter((l) => l.state !== "idle").length, [state.lines]);
  const aiCount = useMemo(() => state.lines.filter((l) => l.aiActive).length, [state.lines]);
  const idleCount = state.lines.length - busyCount;
  // ระบบไม่จำกัดคู่สาย (Auto-Scaling): backend ขยาย/ยุบช่องสายเองตามสายเข้าจริง
  const unlimitedLines = state.unlimitedLines !== false;
  const lineCapacityLabel = unlimitedLines ? "ไม่จำกัดคู่สาย" : `${state.maxLines ?? state.lines.length} คู่สาย`;
  const switchboardBadgeLabel = unlimitedLines
    ? state.lines.length > 5
      ? `ไม่จำกัด • เปิดอยู่ ${state.lines.length} ช่อง`
      : "ไม่จำกัดคู่สาย"
    : lineCapacityLabel;
  const ringingLines = useMemo(() => state.lines.filter((l) => l.state === "ringing_in"), [state.lines]);
  const ringingLine = ringingLines[0];
  const activeAiLine = useMemo(() => state.lines.find((l) => l.aiActive && l.state === "connected"), [state.lines]);
  const trunkOnline = state.trunk.status === "registered" && wsConnected;
  const trunkTone = trunkOnline ? "tone-in" : state.trunk.status === "error" ? "tone-danger" : "tone-held";
  const aiVoiceMode: AiVoiceMode = state.aiVoiceMode === "gemini_live" ? "gemini_live" : "jarvis";
  const ttsProvider: TtsProvider = state.ttsProvider === "omnivoice" ? "omnivoice" : "elevenlabs";
  const ttsShortLabel = ttsProvider === "omnivoice" ? "Local OmniVoice" : "ElevenLabs";
  const ttsSwitching = Boolean(state.ttsSwitching);
  const ttsTargetProvider: TtsProvider = state.ttsTargetProvider || ttsProvider;
  const ttsHintForGeminiLive = "เสียงพูดนี้ใช้กับโหมด J.A.R.V.I.S (กดเลือกเตรียมไว้ล่วงหน้าได้)";
  const clock = new Date(nowMs).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  return (
    <div data-theme={theme} data-alert={ringingLine ? "in" : activeAiLine ? "ai" : "none"} className="cc-root relative min-h-screen">
      {/* Command-center backdrop: ambient glow + drifting grid + telemetry scanline */}
      <div className="cc-ambient" aria-hidden="true" />
      <div className="cc-grid-bg" aria-hidden="true" />
      <div className="cc-scanline" aria-hidden="true" />

      <div className="relative mx-auto max-w-7xl px-4 py-5 sm:px-6 lg:px-8">
        {/* Header */}
        <header className="cc-panel mb-5 flex flex-wrap items-center justify-between gap-4 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3.5">
            <SignalRadar
              tone={ringingLine ? "in" : activeAiLine ? "ai" : "live"}
              mode={ringingLine || activeAiLine ? "alert" : "scan"}
              className="h-12 w-12"
              coreClassName="h-8 w-8"
            >
              <PhoneIncoming className="h-4 w-4" />
            </SignalRadar>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-lg font-bold leading-none tracking-tight cc-text">ระบบ BC Call Center</h1>
                <span className="cc-chip tone-in font-mono tabular-nums">{formatPhone(state.trunk.user)}</span>
              </div>
              <p className="mt-1.5 text-xs leading-none cc-muted">
                ศูนย์บัญชาการรับสายอัตโนมัติ {lineCapacityLabel} • {aiVoiceMode === "gemini_live" ? "Gemini Live 4 (Full-Duplex)" : `J.A.R.V.I.S • เสียงพูด ${ttsShortLabel}`} + จดจำประวัติการคุยรายเบอร์
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Main Workspace Mode Switcher */}
            <div className="inline-flex items-center gap-1 rounded-xl border border-[var(--cc-border)] bg-[var(--cc-inset)] p-1">
              <button
                type="button"
                onClick={() => setActiveView("console")}
                className={`cc-btn h-7 px-3 text-xs ${activeView === "console" ? "cc-btn--tone tone-live" : "border-transparent bg-transparent"}`}
              >
                <Radio className="h-3.5 w-3.5" />
                <span>ศูนย์รับสาย</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveView("crm")}
                className={`cc-btn h-7 px-3 text-xs ${activeView === "crm" ? "cc-btn--tone tone-ai" : "border-transparent bg-transparent"}`}
              >
                <Briefcase className="h-3.5 w-3.5" />
                <span>ระบบ CRM</span>
                {(state.crm?.stats.openTickets ?? 0) > 0 && (
                  <span className="cc-chip tone-danger py-0 text-[10px] tabular-nums">
                    {state.crm?.stats.openTickets}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setActiveView("analytics")}
                className={`cc-btn h-7 px-3 text-xs ${activeView === "analytics" ? "cc-btn--tone tone-in" : "border-transparent bg-transparent"}`}
              >
                <BarChart3 className="h-3.5 w-3.5" />
                <span>สถิติ &amp; ROI</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveView("brain")}
                className={`cc-btn h-7 px-3 text-xs ${activeView === "brain" ? "cc-btn--tone tone-held" : "border-transparent bg-transparent"}`}
              >
                <Brain className="h-3.5 w-3.5" />
                <span>สมอง BC</span>
              </button>
            </div>

            <span className={`cc-chip h-9 rounded-xl px-3 font-mono tabular-nums ${wsConnected ? "tone-in" : "tone-held"}`} title="สถานะเชื่อมต่อเรียลไทม์ (WebSocket)">
              <span className={`cc-led ${wsConnected ? "cc-led--blink" : ""}`} />
              <span>{wsConnected ? `LIVE${wsLatencyMs !== null ? ` ${wsLatencyMs}ms` : ""}` : "กำลังเชื่อมสด..."}</span>
            </span>

            <span className="cc-chip tone-idle h-9 rounded-xl px-3 font-mono tabular-nums">
              <Clock3 className="h-3.5 w-3.5" />
              <span suppressHydrationWarning>{clock}</span>
            </span>

            {isReadOnly ? (
              <>
                <span className={`cc-chip h-9 rounded-xl px-3 ${state.autoAnswerAi ? "tone-ai" : "tone-idle"}`}>
                  <Bot className="h-3.5 w-3.5" />
                  <span>AI รับสายอัตโนมัติ: {state.autoAnswerAi ? "เปิด" : "ปิด"}</span>
                </span>
                <span
                  className={`cc-chip h-9 rounded-xl px-3 ${aiVoiceMode === "gemini_live" ? "tone-ai" : "tone-live"}`}
                  title={
                    aiVoiceMode === "gemini_live"
                      ? "กำลังใช้ Gemini Live 4 — สนทนาสดสองทาง Full-Duplex พูดแทรกได้ทันที"
                      : "กำลังใช้ J.A.R.V.I.S (Local STT + DeepSeek + TTS)"
                  }
                >
                  {aiVoiceMode === "gemini_live" ? <Sparkles className="h-3.5 w-3.5" /> : <Bot className="h-3.5 w-3.5" />}
                  <span>
                    {aiVoiceMode === "gemini_live" ? "โหมดเสียง: Gemini Live 4 • Full-Duplex" : "โหมดเสียง: J.A.R.V.I.S"}
                  </span>
                </span>
                <span
                  className={`cc-chip h-9 rounded-xl px-3 ${ttsProvider === "omnivoice" ? "tone-in" : "tone-ai"}`}
                  title={
                    ttsProvider === "omnivoice"
                      ? "Local Model • OmniVoice Thai บน GPU ในเครื่อง (ไม่มีค่าใช้จ่ายต่อนาที)"
                      : "ElevenLabs Cloud TTS (คิดค่าใช้จ่ายตามจำนวนตัวอักษร)"
                  }
                >
                  {ttsProvider === "omnivoice" ? <Cpu className="h-3.5 w-3.5" /> : <AudioLines className="h-3.5 w-3.5" />}
                  <span>{ttsProvider === "omnivoice" ? "เสียงพูด: Local OmniVoice" : "เสียงพูด: ElevenLabs"}</span>
                </span>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="switch"
                  aria-checked={state.autoAnswerAi}
                  onClick={() => sendCmd({ type: "setAutoAnswerAi", enabled: !state.autoAnswerAi })}
                  className={`cc-btn h-9 gap-2 tone-ai ${state.autoAnswerAi ? "cc-btn--tone" : ""}`}
                >
                  <Bot className="h-3.5 w-3.5" />
                  <span>AI รับสายอัตโนมัติ</span>
                  <span className={`cc-switch ${state.autoAnswerAi ? "is-on" : ""}`} aria-hidden="true">
                    <span className="cc-switch__knob" />
                  </span>
                  <span>{state.autoAnswerAi ? "เปิด" : "ปิด"}</span>
                </button>
                <div
                  role="radiogroup"
                  aria-label="เลือกโหมดระบบเสียง AI"
                  className="inline-flex h-9 items-center gap-1 rounded-xl border border-[var(--cc-border)] bg-[var(--cc-inset)] p-1"
                  title="สลับโหมดเสียง AI สำหรับสายเข้าใหม่"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={aiVoiceMode === "jarvis"}
                    onClick={() => handleSwitchAiVoiceMode("jarvis")}
                    className={`cc-btn h-7 px-2.5 text-xs ${aiVoiceMode === "jarvis" ? "cc-btn--tone tone-live" : "border-transparent bg-transparent"}`}
                    title="โหมด J.A.R.V.I.S (Local STT + DeepSeek + TTS)"
                  >
                    <Bot className="h-3.5 w-3.5" />
                    <span>J.A.R.V.I.S</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={aiVoiceMode === "gemini_live"}
                    disabled={!state.geminiLiveAvailable}
                    onClick={() => handleSwitchAiVoiceMode("gemini_live")}
                    className={`cc-btn h-7 px-2.5 text-xs ${aiVoiceMode === "gemini_live" ? "cc-btn--tone tone-ai" : "border-transparent bg-transparent"}`}
                    title={
                      state.geminiLiveAvailable
                        ? "โหมด Gemini Live 4 — คุยสดสองทาง Full-Duplex พูดแทรกได้ทันที"
                        : "ยังไม่ได้ตั้งค่า GEMINI_LIVE_API_KEY"
                    }
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>Gemini Live 4</span>
                    <span className="cc-chip tone-in h-4 px-1.5 text-[10px]">Full-Duplex</span>
                  </button>
                </div>
                <div
                  role="radiogroup"
                  aria-label="เลือกเสียงพูด AI"
                  className={`inline-flex h-9 items-center gap-1 rounded-xl border border-[var(--cc-border)] bg-[var(--cc-inset)] p-1 ${aiVoiceMode === "gemini_live" ? "opacity-70" : ""}`}
                  title={
                    aiVoiceMode === "gemini_live"
                      ? ttsHintForGeminiLive
                      : "สลับเสียงพูด AI สำหรับประโยคถัดไป"
                  }
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={ttsProvider === "elevenlabs"}
                    disabled={state.ttsAvailable?.elevenlabs === false || ttsSwitching}
                    onClick={() => handleSwitchTtsProvider("elevenlabs")}
                    className={`cc-btn h-7 px-2.5 text-xs ${ttsProvider === "elevenlabs" ? "cc-btn--tone tone-ai" : "border-transparent bg-transparent"}`}
                    title={
                      state.ttsAvailable?.elevenlabs === false
                        ? "ElevenLabs Cloud TTS — ตอนนี้ใช้ไม่ได้ (โควตาหมดหรือยังไม่ได้ตั้งค่า API Key)"
                        : aiVoiceMode === "gemini_live"
                          ? `ElevenLabs Cloud TTS — ${ttsHintForGeminiLive}`
                          : "ElevenLabs Cloud TTS (เสียงบนคลาวด์ คิดค่าใช้จ่ายตามตัวอักษร)"
                    }
                  >
                    <AudioLines className="h-3.5 w-3.5" />
                    <span>ElevenLabs</span>
                    {ttsSwitching && ttsTargetProvider === "elevenlabs" && (
                      <span className="cc-chip tone-held h-4 px-1.5 text-[10px]">กำลังโหลด...</span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={ttsProvider === "omnivoice"}
                    disabled={ttsSwitching}
                    onClick={() => handleSwitchTtsProvider("omnivoice")}
                    className={`cc-btn h-7 px-2.5 text-xs ${ttsProvider === "omnivoice" ? "cc-btn--tone tone-in" : "border-transparent bg-transparent"}`}
                    title={
                      aiVoiceMode === "gemini_live"
                        ? `Local Model • OmniVoice Thai บน GPU ในเครื่อง — ${ttsHintForGeminiLive}`
                        : "Local Model • OmniVoice Thai บน GPU ในเครื่อง (ไม่มีค่าใช้จ่ายต่อนาที)"
                    }
                  >
                    <Cpu className="h-3.5 w-3.5" />
                    <span>Local Model</span>
                    {ttsSwitching && ttsTargetProvider === "omnivoice" ? (
                      <span className="cc-chip tone-held h-4 px-1.5 text-[10px]">กำลังโหลด...</span>
                    ) : (
                      <span className="cc-chip tone-in h-4 px-1.5 text-[10px] font-mono tabular-nums">฿0</span>
                    )}
                  </button>
                </div>
              </>
            )}

            <span className={`cc-chip ${trunkTone} h-9 rounded-xl px-3`}>
              <span className={`cc-led ${trunkOnline || state.trunk.status === "error" ? "" : "cc-led--blink"}`} />
              <span>
                {trunkOnline
                  ? `ออนไลน์ (${state.trunk.ip || state.trunk.host})`
                  : state.trunk.status === "error"
                    ? `ขัดข้อง: ${state.trunk.error}`
                    : "กำลังเชื่อมต่อ SIP..."}
              </span>
            </span>

            {!isReadOnly && (
              <button
                type="button"
                role="switch"
                aria-checked={audioReady}
                onClick={() => void toggleAudio()}
                className={`cc-btn h-9 gap-2 tone-live ${audioReady ? "cc-btn--tone" : ""}`}
                title={audioReady ? "กดเพื่อปิดเสียงและไมโครโฟน" : "กดเพื่อเปิดเสียงและไมโครโฟน"}
              >
                {audioReady ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
                <span>เสียง/ไมค์</span>
                <span className={`cc-switch ${audioReady ? "is-on" : ""}`} aria-hidden="true">
                  <span className="cc-switch__knob" />
                </span>
                <span>{audioReady ? "เปิด" : "ปิด"}</span>
              </button>
            )}

            <button
              type="button"
              role="switch"
              aria-checked={voiceAlertEnabled}
              onClick={toggleVoiceAlert}
              className={`cc-btn h-9 gap-2 tone-in ${voiceAlertEnabled ? "cc-btn--tone" : ""}`}
              title={voiceAlertEnabled ? "กดเพื่อปิดเสียงเตือน + เสียงพูด Ticket" : "กดเพื่อเปิดเสียงเตือน + เสียงพูด Ticket"}
            >
              {voiceAlertEnabled ? <BellRing className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
              <span>เสียงเตือน Ticket</span>
              <span className={`cc-switch ${voiceAlertEnabled ? "is-on" : ""}`} aria-hidden="true">
                <span className="cc-switch__knob" />
              </span>
              <span>{voiceAlertEnabled ? "เปิด" : "ปิด"}</span>
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              className="cc-btn h-9"
              title={isDark ? "สลับเป็นโหมดสว่าง" : "สลับเป็นโหมดมืด"}
            >
              {isDark ? <Sun className="h-3.5 w-3.5 text-amber-300" /> : <Moon className="h-3.5 w-3.5 text-indigo-600" />}
              <span>{isDark ? "โหมดสว่าง" : "โหมดมืด"}</span>
            </button>

            {!isReadOnly && (
              <button
                type="button"
                onClick={() => {
                  if (sendCmd({ type: "reregister" })) {
                    setReregistering(true);
                    setToast("กำลังสั่งเชื่อมต่อ SIP Trunk ใหม่...");
                    window.setTimeout(() => setReregistering(false), 1500);
                  }
                }}
                className="cc-btn h-9 w-9 px-0"
                title="เชื่อมต่อ SIP ใหม่"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${reregistering ? "animate-spin" : ""}`} />
              </button>
            )}

            <AuthControls
              auth={auth}
              isDark={isDark}
              onGoogleCredential={handleGoogleCredential}
              onLogout={handleLogout}
            />
          </div>
        </header>

        <div role="note" className="cc-banner tone-live mb-4 px-4 py-2.5">
          <Bot className="h-4 w-4 shrink-0" />
          <span>
            สำหรับลูกค้าถ้าเป็น <strong>BC Account เวอร์ชันเก่า</strong> ให้ฝากเบอร์โทรกลับ เดี๋ยวเจ้าหน้าที่ติดต่อกลับ • ตอนนี้เวอร์ชันล่าสุดคือ{" "}
            <strong>BC Ai Account</strong> ถาม J.A.R.V.I.S ได้ในเวอร์ชันใหม่
          </span>
        </div>

        {auth.loaded && isReadOnly && (
          <div role="status" className="cc-banner tone-held mb-4 px-4 py-2.5">
            <Lock className="h-4 w-4 shrink-0" />
            <span>
              โหมดผู้ชม (ดูได้ทุกฟีเจอร์) • ข้อมูลที่เป็นความลับทั้งหมด (เบอร์โทร ชื่อและบริษัทลูกค้า โน้ตส่วนตัว ไฟล์บันทึกเสียง และสิทธิ์ควบคุม) ถูกปกปิดไว้ สงวนสิทธิ์เฉพาะผู้ดูแลระบบ
            </span>
          </div>
        )}

        {pendingCallbacks.length > 0 && (
          <CallbackAlertPanel
            tickets={pendingCallbacks}
            readOnly={isReadOnly}
            voiceAlertEnabled={voiceAlertEnabled}
            audioBlocked={audioBlocked}
            onAcknowledgeTicket={handleAcknowledgeTicket}
            onCloseTicket={handleCloseTicket}
            onReplayVoice={handleReplayTicketVoice}
            onUnlockAudio={handleUnlockAudio}
            onOpenCrmTickets={handleOpenCrmTickets}
          />
        )}

        {/* Command Center Alert Hero */}
        {ringingLine || activeAiLine ? (
          <CommandAlertHero
            line={(ringingLine || activeAiLine) as SipLine}
            isRinging={Boolean(ringingLine)}
            queuedCount={Math.max(0, ringingLines.length - 1)}
            autoAnswerAi={state.autoAnswerAi}
            aiVoiceMode={aiVoiceMode}
            nowMs={nowMs}
            meter={meters[((ringingLine || activeAiLine) as SipLine).lineId]}
            readOnly={isReadOnly}
            onAnswer={handleAnswer}
            onReject={handleReject}
            onTakeOver={handleTakeOverAi}
          />
        ) : (
          <StandbyStrip busyCount={busyCount} autoAnswerAi={state.autoAnswerAi} aiVoiceMode={aiVoiceMode} />
        )}

        {(toast || micWarning) && (
          <div role="status" className="cc-banner tone-held mb-4 px-4 py-2.5">
            <TriangleAlert className="h-4 w-4 shrink-0" />
            <span>{toast || `คำเตือนไมโครโฟน: ${micWarning}`}</span>
          </div>
        )}

        {activeView === "brain" ? (
          <BrainWorkspace readOnly={isReadOnly} onNotify={(m) => setToast(m)} />
        ) : activeView === "analytics" ? (
          <AnalyticsWorkspace readOnly={isReadOnly} syncVersion={syncVersion} onNotify={(m) => setToast(m)} />
        ) : activeView === "crm" ? (
          <CrmWorkspace
            crm={
              (state.crm as CrmState) || {
                customers: [],
                tickets: [],
                stats: { totalCustomers: 0, vipOrRisk: 0, openTickets: 0, urgentTickets: 0, avgCsat: null },
              }
            }
            callLogs={callLogs}
            initialPhone={crmFocusPhone}
            initialSubTab={crmSubTab}
            onSubTabChange={setCrmSubTab}
            readOnly={isReadOnly}
            onNotify={(m) => setToast(m)}
            onUpsertCustomer={(customer) => {
              if (sendCmd({ type: "crmUpsertCustomer", customer })) {
                setToast("บันทึกข้อมูลลูกค้าลง CRM เรียบร้อยแล้ว");
              }
            }}
            onCreateTicket={(ticket) => {
              if (sendCmd({ type: "crmCreateTicket", ticket })) {
                setToast("สร้างเคสติดตามงานใหม่เรียบร้อยแล้ว");
              }
            }}
            onUpdateTicket={(id, patch) => sendCmd({ type: "crmUpdateTicket", id, patch })}
            onAcknowledgeTicket={handleAcknowledgeTicket}
            onCloseTicket={handleCloseTicket}
            onDeleteTicket={(id) => {
              if (sendCmd({ type: "crmDeleteTicket", id })) {
                setToast("ลบเคสเรียบร้อยแล้ว");
              }
            }}
            onOpenQaLog={(_phone, sessionId) => openQaLog(sessionId)}
          />
        ) : (
          <>
            {/* KPI telemetry */}
            <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {unlimitedLines ? (
                <KpiTile
                  tone="in"
                  label="คู่สายสแตนด์บาย"
                  value={idleCount}
                  suffix="• ขยายอัตโนมัติ"
                  meter={idleCount}
                  meterMax={Math.max(5, Math.min(10, state.lines.length))}
                  icon={<Phone className="h-4 w-4" />}
                />
              ) : (
                <KpiTile
                  tone="in"
                  label="คู่สายว่าง"
                  value={idleCount}
                  suffix={`/ ${state.lines.length}`}
                  meter={idleCount}
                  meterMax={Math.max(5, Math.min(10, state.lines.length))}
                  icon={<Phone className="h-4 w-4" />}
                />
              )}
              <KpiTile tone="live" label="กำลังให้บริการ" value={busyCount} meter={busyCount} icon={<PhoneCall className="h-4 w-4" />} />
              <KpiTile tone="ai" label="J.A.R.V.I.S ดูแล" value={aiCount} meter={aiCount} icon={<Bot className="h-4 w-4" />} />
              <KpiTile
                tone={(state.crm?.stats.openTickets ?? 0) > 0 ? "danger" : "held"}
                label="เคส CRM เปิดค้าง"
                value={state.crm?.stats.openTickets ?? 0}
                icon={<Briefcase className="h-4 w-4" />}
                onClick={handleOpenCrmTickets}
              />
            </div>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              {/* Left: 5-line switchboard */}
              <section className="space-y-3 lg:col-span-7">
                <div className="flex flex-wrap items-center justify-between gap-3 px-1">
                  <h2 className="inline-flex items-center gap-2 text-sm font-semibold leading-none cc-text">
                    <Radio className="h-4 w-4" />
                    <span>แผงรับสายอัตโนมัติ</span>
                    <span className="cc-chip tone-in">{switchboardBadgeLabel}</span>
                    <span className="cc-chip tone-idle">รับสายเข้าเท่านั้น</span>
                  </h2>
                  <div className="inline-flex flex-wrap items-center gap-1.5" aria-label="สถานะคู่สายทั้งหมด">
                    {state.lines.map((l) => (
                      <span key={l.lineId} className={`cc-rail tone-${lineTone(l)}`} title={`คู่สาย ${l.lineId}: ${lineStatusLabel(l)}`}>
                        <span className={`cc-led ${l.state === "ringing_in" ? "cc-led--blink" : ""}`} />
                        <span className="font-mono tabular-nums">L{l.lineId}</span>
                      </span>
                    ))}
                  </div>
                </div>

                <div className="space-y-3">
                  {state.lines.map((line) => (
                    <LineCard
                      key={line.lineId}
                      line={line}
                      isDark={isDark}
                      isActiveAudio={state.activeAudioLine === line.lineId}
                      nowMs={nowMs}
                      meter={meters[line.lineId]}
                      readOnly={isReadOnly}
                      onAnswer={handleAnswer}
                      onReject={handleReject}
                      onHangup={(id) => sendCmd({ type: "hangup", lineId: id })}
                      onMute={(id) => sendCmd({ type: "mute", lineId: id })}
                      onHold={(id) => sendCmd({ type: "hold", lineId: id })}
                      onSelectAudio={(id) => void handleSelectAudio(id)}
                      onTakeOverAi={handleTakeOverAi}
                      onAttachAi={(id) => sendCmd({ type: "attachAi", lineId: id })}
                      onViewCallerHistory={(phone) => {
                        setCrmFocusPhone(phone);
                        viewCaller(phone);
                      }}
                      onChangeLanguage={(lineId, language) => {
                        if (sendCmd({ type: "setLineLanguage", lineId, language })) {
                          setToast(
                            language
                              ? `เปลี่ยนภาษาคู่สาย ${lineId} เป็น ${languageShortLabel(language)} และบันทึกลง CRM แล้ว`
                              : `ตั้งค่าภาษาคู่สาย ${lineId} เป็นอัตโนมัติแล้ว`
                          );
                        }
                      }}
                      onBlockCaller={(phone) => {
                        if (sendCmd({ type: "shieldBlock", phone, reason: "บล็อกด่วนจากแผงรับสาย (ก่อกวน/แกล้งโทร)", durationMin: 0 })) {
                          setToast(`บล็อกเบอร์ ${formatPhone(phone)} และตัดสายเรียบร้อยแล้ว`);
                        }
                      }}
                    />
                  ))}
                </div>

                <p className="inline-flex items-center gap-1.5 px-1 text-[11px] leading-none cc-dim">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>SIP UDP :</span>
                  <span className="font-mono tabular-nums">{state.trunk.port}</span>
                  <span>
                    • {aiVoiceMode === "gemini_live" ? "Gemini Live 4 Full-Duplex" : `WebRTC J.A.R.V.I.S Bridge • เสียงพูด ${ttsShortLabel}`} • Call Shield {state.shield?.config?.enabled === false ? "OFF" : "ON"} • CRM Active
                  </span>
                </p>

                <CallShieldPanel
                  shield={state.shield}
                  readOnly={isReadOnly}
                  onToggleEnabled={(enabled) => {
                    if (sendCmd({ type: "shieldSetEnabled", enabled })) {
                      setToast(enabled ? "เปิดเกราะป้องกันการยิงสาย / คนแกล้งแล้ว" : "ปิดเกราะป้องกันชั่วคราวแล้ว");
                    }
                  }}
                  onBlockNumber={(phone, reason, durationMin) => {
                    if (sendCmd({ type: "shieldBlock", phone, reason, durationMin })) {
                      setToast(`เพิ่มเบอร์ ${formatPhone(phone)} เข้ารายการบล็อกแล้ว`);
                    }
                  }}
                  onUnblockNumber={(phone) => {
                    if (sendCmd({ type: "shieldUnblock", phone })) {
                      setToast(`ปลดบล็อกเบอร์ ${formatPhone(phone)} เรียบร้อยแล้ว`);
                    }
                  }}
                  onAddWhitelist={(phone, note) => {
                    if (sendCmd({ type: "shieldWhitelistAdd", phone, note })) {
                      setToast(`เพิ่มเบอร์ ${formatPhone(phone)} เข้า Whitelist แล้ว`);
                    }
                  }}
                  onRemoveWhitelist={(phone) => {
                    if (sendCmd({ type: "shieldWhitelistRemove", phone })) {
                      setToast(`ลบเบอร์ ${formatPhone(phone)} ออกจาก Whitelist แล้ว`);
                    }
                  }}
                />
              </section>

              {/* Right: post-call QA, caller memory, recent calls */}
              <aside className="space-y-4 lg:col-span-5">
                <div className="cc-panel p-4">
                  <div className="cc-tabs mb-4" role="tablist">
                    <TabButton
                      active={rightTab === "callbacks"}
                      tone="danger"
                      onClick={() => setRightTab("callbacks")}
                      icon={<BellRing className="h-3.5 w-3.5 shrink-0" />}
                      className="px-1.5 text-[11.5px]"
                    >
                      <span>โทรกลับ</span>
                      {pendingCallbacks.length > 0 && (
                        <span className="cc-chip tone-danger h-4 px-1.5 text-[10px] tabular-nums">
                          {pendingCallbacks.length}
                        </span>
                      )}
                    </TabButton>
                    <TabButton
                      active={rightTab === "qa"}
                      tone="ai"
                      onClick={() => setRightTab("qa")}
                      icon={<Sparkles className="h-3.5 w-3.5 shrink-0" />}
                      className="px-1.5 text-[11.5px]"
                    >
                      <span>บันทึก QA</span>
                      <span className="tabular-nums">({callLogs.length})</span>
                    </TabButton>
                    <TabButton
                      active={rightTab === "callers"}
                      tone="live"
                      onClick={() => setRightTab("callers")}
                      icon={<Users className="h-3.5 w-3.5 shrink-0" />}
                      className="px-1.5 text-[11.5px]"
                    >
                      <span>รายเบอร์</span>
                      <span className="tabular-nums">({callers.length})</span>
                    </TabButton>
                    <TabButton
                      active={rightTab === "history"}
                      tone="in"
                      onClick={() => setRightTab("history")}
                      icon={<History className="h-3.5 w-3.5 shrink-0" />}
                      className="px-1.5 text-[11.5px]"
                    >
                      <span>สายเข้า</span>
                      <span className="tabular-nums">({state.history.length})</span>
                    </TabButton>
                  </div>

                  {rightTab === "callbacks" && (
                    <CallbackTicketList
                      tickets={callbackTickets}
                      readOnly={isReadOnly}
                      onAcknowledgeTicket={handleAcknowledgeTicket}
                      onCloseTicket={handleCloseTicket}
                      onReplayVoice={handleReplayTicketVoice}
                      onOpenCrmTickets={handleOpenCrmTickets}
                    />
                  )}
                  {rightTab === "qa" && <CallLogList logs={callLogs} onOpen={openQaLog} />}
                  {rightTab === "callers" && (
                    <CallerMemory callers={callers} active={activeCallerRecord} onSelect={setSelectedCallerPhone} onOpenLog={openQaLog} />
                  )}
                  {rightTab === "history" && <HistoryList history={state.history} onSelect={viewCaller} />}
                </div>
              </aside>
            </div>

            <div className="mt-6">
              <JeadInfoRequestPanel
                readOnly={isReadOnly}
                syncVersion={syncVersion}
                onNotify={(m) => setToast(m)}
              />
            </div>
          </>
        )}

        {/* Open-Source Credits & GitHub Attribution Footer */}
        <footer className="cc-panel mt-6 px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold cc-text">ที่มาของระบบและโอเพ่นซอร์สที่ใช้พัฒนา (Credits):</span>
              <a
                href="https://github.com/jaturapornchai/bccallcenter"
                target="_blank"
                rel="noopener noreferrer"
                className="cc-chip tone-in hover:opacity-90"
              >
                <span>GitHub: jaturapornchai/bccallcenter</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            <span className="text-[11px] cc-dim">ระบบ BC Call Center • J.A.R.V.I.S • Inbound 5-Line AI Telephony</span>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px]">
            {[
              { name: "Next.js", url: "https://github.com/vercel/next.js" },
              { name: "werift-webrtc", url: "https://github.com/shinyoshiaki/werift-webrtc" },
              { name: "FastRTC", url: "https://github.com/gradio-app/fastrtc" },
              { name: "Faster-Whisper", url: "https://github.com/SYSTRAN/faster-whisper" },
              { name: "OmniVoice TTS", url: "https://github.com/k2-fsa/OmniVoice" },
              { name: "Gemini Live 4", url: "https://ai.google.dev/gemini-api/docs/live" },
              { name: "Ollama / DeepSeek", url: "https://github.com/ollama/ollama" },
              { name: "LiveKit Agents", url: "https://github.com/livekit/agents" },
            ].map((item) => (
              <a
                key={item.name}
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                className="cc-chip tone-idle hover:opacity-85"
              >
                <span>{item.name}</span>
                <ExternalLink className="h-2.5 w-2.5" />
              </a>
            ))}
          </div>
        </footer>
      </div>

      {selectedLog && <CallQaDrawer log={selectedLog} onClose={closeDrawer} onReanalyze={handleReanalyze} readOnly={isReadOnly} />}
    </div>
  );
}

/* ===================================================================== */

function CommandAlertHero({
  line,
  isRinging,
  queuedCount,
  autoAnswerAi,
  aiVoiceMode,
  nowMs,
  meter,
  readOnly = false,
  onAnswer,
  onReject,
  onTakeOver,
}: {
  line: SipLine;
  isRinging: boolean;
  queuedCount: number;
  autoAnswerAi: boolean;
  aiVoiceMode: AiVoiceMode;
  nowMs: number;
  meter?: { in: number; out: number };
  readOnly?: boolean;
  onAnswer: (lineId: number) => void;
  onReject: (lineId: number) => void;
  onTakeOver: (lineId: number) => void;
}) {
  const tone = isRinging ? "in" : "ai";
  const returning = line.callerHasHistory || (line.callerTotalCalls ?? 0) > 1;
  const lineIsGeminiLive = line.aiEngine === "gemini_live" || (isRinging && aiVoiceMode === "gemini_live");
  return (
    <section
      key={`${tone}-${line.lineId}`}
      aria-live="assertive"
      className={`cc-hero tone-${tone} ${isRinging ? "cc-hero--alert" : ""} mb-5 px-5 py-5 sm:px-7`}
    >
      <span className="cc-hero__scan" aria-hidden="true" />
      <span className="cc-beam" aria-hidden="true" />
      <span className="cc-brackets" aria-hidden="true" />

      <div className="relative flex flex-wrap items-center gap-6">
        <SignalRadar tone={tone} mode="alert" className="h-28 w-28" coreClassName="h-14 w-14">
          {isRinging ? <PhoneIncoming className="h-6 w-6 cc-float" /> : <Bot className="h-6 w-6" />}
        </SignalRadar>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="cc-chip">
              <span className="cc-led cc-led--blink" />
              <span>
                {isRinging
                  ? "แจ้งเตือนสายเรียกเข้า"
                  : lineIsGeminiLive
                    ? "Gemini Live 4 กำลังสนทนา (Full-Duplex)"
                    : "J.A.R.V.I.S กำลังสนทนา"}
              </span>
            </span>
            <span className="cc-chip tone-idle">
              <span>คู่สาย</span>
              <span className="font-mono tabular-nums">{line.lineId}</span>
            </span>
            {queuedCount > 0 && (
              <span className="cc-chip tone-held">
                <span>รอคิวอีก</span>
                <span className="tabular-nums">{queuedCount}</span>
                <span>สาย</span>
              </span>
            )}
            {line.liveSignal && (
              <span className={`cc-chip tone-${line.liveSignal.tone}`}>
                {line.liveSignal.sentiment === "frustrated" ? (
                  <TriangleAlert className="h-3 w-3" />
                ) : line.liveSignal.buyingIntent === "high" ? (
                  <Flame className="h-3 w-3" />
                ) : (
                  <Sparkles className="h-3 w-3" />
                )}
                <span>{line.liveSignal.label}</span>
              </span>
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-4">
            <span className="font-mono text-3xl font-bold leading-none tracking-wide tabular-nums cc-text sm:text-4xl">
              {formatPhone(line.remoteNumber)}
            </span>
            <AudioEqualizer bars={16} className="h-8" />
          </div>
          {(line.crmName || line.crmCompany || line.remoteName) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm leading-none cc-muted">
              <span>{[line.crmName || line.remoteName, line.crmCompany].filter(Boolean).join(" • ")}</span>
              {line.crmTier === "vip" && <span className="cc-chip tone-ai">VIP</span>}
              {line.crmTier === "at_risk" && <span className="cc-chip tone-danger">ต้องดูแลพิเศษ</span>}
              {(line.crmOpenTickets ?? 0) > 0 && (
                <span className="cc-chip tone-danger">เคสค้าง {line.crmOpenTickets}</span>
              )}
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="cc-chip tone-idle font-mono tabular-nums">
              <Timer className="h-3 w-3" />
              <span>
                {isRinging ? "รอสาย " : "คุยแล้ว "}
                {formatDuration(line.connectedAt || line.startedAt, nowMs)}
              </span>
            </span>
            <span className={`cc-chip ${returning ? "tone-held" : "tone-idle"}`}>
              <History className="h-3 w-3" />
              {returning ? (
                <>
                  <span>ลูกค้าเก่า • ครั้งที่</span>
                  <span className="tabular-nums">{line.callerTotalCalls}</span>
                </>
              ) : (
                <span>สายใหม่ ยังไม่มีประวัติ</span>
              )}
            </span>
            <span className={`cc-chip ${line.language ? "tone-live" : "tone-held"}`}>
              <span>🌐 {languageShortLabel(line.language)}</span>
            </span>
            {isRinging && autoAnswerAi && (
              <span className="cc-chip tone-ai">
                {lineIsGeminiLive ? <Sparkles className="h-3 w-3" /> : <Bot className="h-3 w-3" />}
                <span>
                  {lineIsGeminiLive ? "Gemini Live 4 (Full-Duplex) จะรับสายอัตโนมัติ" : "J.A.R.V.I.S จะรับสายอัตโนมัติ"}
                </span>
              </span>
            )}
            {!isRinging && line.aiStatus && (
              <span className="cc-chip tone-ai">
                <span className="cc-led cc-led--blink" />
                <span>{line.aiStatus}</span>
              </span>
            )}
            {!isRinging && meter && (
              <span className="cc-chip tone-idle gap-2 font-mono text-[11px]">
                <span>ผู้โทร</span>
                <span className="inline-block h-1.5 w-12 overflow-hidden rounded-full bg-white/10">
                  <span className="block h-full rounded-full bg-emerald-400 transition-[width] duration-100" style={{ width: `${Math.min(100, meter.in)}%` }} />
                </span>
                <span>AI</span>
                <span className="inline-block h-1.5 w-12 overflow-hidden rounded-full bg-white/10">
                  <span className="block h-full rounded-full bg-cyan-400 transition-[width] duration-100" style={{ width: `${Math.min(100, meter.out)}%` }} />
                </span>
              </span>
            )}
          </div>

          {!isRinging && ((line.liveMessages && line.liveMessages.length > 0) || line.aiPartial || line.aiTranscript) && (
            <div className="cc-inset mt-3 space-y-1.5 p-3 text-xs leading-relaxed">
              {(line.liveMessages || []).slice(-5).map((m, idx) => (
                <div
                  key={`${m.at}-${idx}`}
                  className={`px-2.5 py-1.5 ${m.role === "caller" ? "cc-bubble" : "cc-quote tone-ai"}`}
                >
                  <span className="font-semibold">{m.role === "caller" ? "ผู้โทร: " : "J.A.R.V.I.S: "}</span>
                  <span>{m.text}</span>
                </div>
              ))}
              {line.aiPartial && (
                <div className="cc-bubble border border-emerald-400/40 px-2.5 py-1.5 text-emerald-300">
                  <span className="font-semibold">กำลังฟังสด: </span>
                  <span className="cc-caret">{line.aiPartial}</span>
                </div>
              )}
              {!line.aiPartial && (!line.liveMessages || line.liveMessages.length === 0) && line.aiTranscript && (
                <p className="cc-quote tone-ai px-2.5 py-1.5">
                  <span className="cc-caret">{line.aiTranscript}</span>
                </p>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {readOnly ? (
            <span className="cc-chip tone-held h-10 rounded-xl px-4">
              <Lock className="h-4 w-4" />
              <span>โหมดผู้ชม (ดูอย่างเดียว)</span>
            </span>
          ) : isRinging ? (
            <>
              <button type="button" onClick={() => onAnswer(line.lineId)} className="cc-btn cc-btn--solid cc-btn--xl tone-in">
                <Phone className="h-4 w-4" />
                <span>กดรับสายทันที</span>
              </button>
              <button type="button" onClick={() => onReject(line.lineId)} className="cc-btn cc-btn--tone cc-btn--xl tone-danger">
                <PhoneOff className="h-4 w-4" />
                <span>ปฏิเสธสาย</span>
              </button>
            </>
          ) : (
            <button type="button" onClick={() => onTakeOver(line.lineId)} className="cc-btn cc-btn--solid cc-btn--xl tone-in">
              <UserCheck className="h-4 w-4" />
              <span>รับสายแทน AI</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function StandbyStrip({
  busyCount,
  autoAnswerAi,
  aiVoiceMode,
}: {
  busyCount: number;
  autoAnswerAi: boolean;
  aiVoiceMode: AiVoiceMode;
}) {
  const isGeminiLive = aiVoiceMode === "gemini_live";
  return (
    <section className="cc-hero tone-live mb-5 px-5 py-3.5">
      <span className="cc-brackets" aria-hidden="true" />
      <div className="relative flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-4">
          <SignalRadar tone="live" mode="scan" className="h-14 w-14" coreClassName="h-7 w-7">
            <ShieldCheck className="h-3.5 w-3.5" />
          </SignalRadar>
          <div className="min-w-0">
            <div className="inline-flex flex-wrap items-center gap-2 text-sm font-semibold leading-none cc-text">
              <span className="cc-led" />
              {busyCount > 0 ? (
                <>
                  <span>กำลังให้บริการ</span>
                  <span className="font-mono tabular-nums">{busyCount}</span>
                  <span>สาย • เฝ้าระวังคู่สายว่าง</span>
                </>
              ) : (
                <span>สแตนด์บาย • เฝ้าระวังสายเข้าแบบไม่จำกัดคู่สาย (ขยายอัตโนมัติ)</span>
              )}
              {isGeminiLive && (
                <span className="cc-chip tone-ai">
                  <Sparkles className="h-3 w-3" />
                  <span>Gemini Live 4 • Full-Duplex</span>
                </span>
              )}
            </div>
            <p className="mt-1.5 text-xs leading-none cc-muted">
              {autoAnswerAi
                ? isGeminiLive
                  ? "เมื่อมีสายเข้า Gemini Live 4 จะรับสายอัตโนมัติแบบ Full-Duplex (พูดโต้ตอบสวนกันได้ทันที + ค้นสมอง BC สด)"
                  : "เมื่อมีสายเข้า J.A.R.V.I.S จะรับสายอัตโนมัติ (ไม่มีเสียงโทรศัพท์เรียลไทม์บนเว็บ)"
                : "เมื่อมีสายเข้า ระบบจะแสดงสถานะบนหน้าจอโดยไม่เปิดเสียงโทรศัพท์เรียลไทม์"}
            </p>
          </div>
        </div>
        <AudioEqualizer bars={24} active={false} className="hidden h-6 sm:inline-flex" />
      </div>
    </section>
  );
}

function KpiTile({
  tone,
  label,
  value,
  suffix,
  meter,
  meterMax = 5,
  icon,
  onClick,
}: {
  tone: "in" | "live" | "ai" | "held" | "danger";
  label: string;
  value: number;
  suffix?: string;
  meter?: number;
  /** จำนวนขีดของ meter (จำกัดไม่เกิน 10 ขีด กันล้นการ์ดเมื่อมีคู่สายหลายสิบสาย) */
  meterMax?: number;
  icon: ReactNode;
  onClick?: () => void;
}) {
  const segCount = Math.max(1, Math.min(10, Math.round(meterMax)));
  const inner = (
    <>
      <div className="min-w-0 text-left">
        <div className="text-xs leading-none cc-muted">{label}</div>
        <div className="mt-2 flex flex-wrap items-baseline gap-x-1.5 gap-y-1 font-mono leading-none tabular-nums">
          <span className="text-2xl font-bold cc-ink">{value}</span>
          {suffix && <span className="text-sm cc-dim">{suffix}</span>}
        </div>
        {meter !== undefined && (
          <div className="cc-meter flex-wrap" aria-hidden="true">
            {Array.from({ length: segCount }, (_, i) => (
              <span
                key={i}
                className={`cc-meter__seg ${i < Math.round((Math.max(0, meter) / Math.max(1, meterMax)) * segCount) ? "is-on" : ""}`}
              />
            ))}
          </div>
        )}
      </div>
      <span className="cc-icon-tile">{icon}</span>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`cc-panel tone-${tone} flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition hover:brightness-105`}
      >
        {inner}
      </button>
    );
  }
  return (
    <div className={`cc-panel tone-${tone} flex items-center justify-between gap-3 px-4 py-3`}>
      {inner}
    </div>
  );
}

function TabButton({
  active,
  tone,
  onClick,
  icon,
  className = "",
  children,
}: {
  active: boolean;
  tone: "ai" | "live" | "in" | "danger";
  onClick: () => void;
  icon: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button type="button" role="tab" aria-selected={active} onClick={onClick} className={`cc-tab tone-${tone} ${active ? "is-active" : ""} ${className}`}>
      {icon}
      {children}
    </button>
  );
}

function CallLogList({ logs, onOpen }: { logs: CallLogEntry[]; onOpen: (sessionId: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  if (logs.length === 0) {
    return (
      <div className="cc-empty px-4 py-10 text-center text-xs">
        ยังไม่มีบันทึกหลังสาย — เมื่อวางสาย ระบบจะบันทึกบทสนทนาและให้ DeepSeek วิเคราะห์คุณภาพสายให้อัตโนมัติ
      </div>
    );
  }
  const visible = expanded ? logs : logs.slice(0, 6);
  return (
    <div className="space-y-2">
      {visible.map((log) => {
        const status = callStatusMeta(log.status);
        const sentiment = sentimentMeta(log.analysis?.sentiment);
        const csat = log.analysis?.csatScore;
        return (
          <button key={log.sessionId} type="button" onClick={() => onOpen(log.sessionId)} className={`cc-log tone-${status.tone}`}>
            <span className="cc-icon-tile h-9 w-9">
              {log.status === "active" ? <PhoneCall className="h-3.5 w-3.5" /> : <PhoneIncoming className="h-3.5 w-3.5" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-semibold leading-none tabular-nums cc-text">{formatPhone(log.phone)}</span>
                <span className="text-[11px] leading-none tabular-nums cc-dim">{formatDateTime(log.startedAt)}</span>
              </span>
              <span className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] leading-none cc-muted">
                <span>{status.label}</span>
                <span>•</span>
                <span className="font-mono tabular-nums">{formatSeconds(log.durationSec)}</span>
                <span>•</span>
                <span className="tabular-nums">{log.messages.length} ข้อความ</span>
                {log.cost && (
                  <>
                    <span>•</span>
                    <span
                      className="inline-flex items-center gap-1 font-mono font-semibold tabular-nums cc-text"
                      title={
                        log.cost.accuracy === "exact"
                          ? `ค่าใช้จ่ายจริงจาก Token: ฿${log.cost.totalThbExact} ($1 = ฿${log.cost.fxUsdToThb})`
                          : `ค่าใช้จ่ายประมาณการ: ฿${log.cost.totalThbExact} ($1 = ฿${log.cost.fxUsdToThb})`
                      }
                    >
                      <Coins className="h-3 w-3 opacity-80" />
                      <span>฿{log.cost.totalThb}</span>
                    </span>
                  </>
                )}
              </span>
              {log.analysis?.topic && <span className="mt-1.5 block truncate text-xs leading-snug cc-text">{log.analysis.topic}</span>}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1.5">
              {log.analysisStatus === "analyzing" ? (
                <span className="cc-chip tone-ai">
                  <AudioEqualizer bars={4} className="h-3" />
                  <span>กำลังวิเคราะห์</span>
                </span>
              ) : log.analysis && !log.analysis.error ? (
                <>
                  {sentiment && <span className={`cc-led tone-${sentiment.tone}`} title={sentiment.label} />}
                  <span className={`cc-chip tone-${scoreTone(csat)} font-mono tabular-nums`} title="CSAT">
                    CSAT {formatScore(csat)}
                  </span>
                </>
              ) : (
                <span className={`cc-chip ${log.analysisStatus === "error" || log.analysis?.error ? "tone-danger" : "tone-idle"}`}>
                  {log.analysisStatus === "error" || log.analysis?.error ? "วิเคราะห์ไม่สำเร็จ" : "รอวิเคราะห์ QA"}
                </span>
              )}
              <ChevronRight className="h-4 w-4 cc-dim" />
            </span>
          </button>
        );
      })}
      {logs.length > 6 && (
        <button type="button" onClick={() => setExpanded((v) => !v)} className="cc-btn h-8 w-full text-xs">
          {expanded ? "ย่อรายการบันทึก QA" : `ดูทั้งหมด (+${logs.length - 6} รายการ)`}
        </button>
      )}
    </div>
  );
}

function CallerMemory({
  callers,
  active,
  onSelect,
  onOpenLog,
}: {
  callers: CallerRecord[];
  active: CallerRecord | null;
  onSelect: (phone: string) => void;
  onOpenLog: (sessionId: string) => void;
}) {
  const [showAllSessions, setShowAllSessions] = useState(false);
  if (callers.length === 0 || !active) {
    return (
      <div className="cc-empty px-4 py-10 text-center text-xs">
        ยังไม่มีประวัติสนทนา — เมื่อมีสายเข้า ระบบจะบันทึกบทสนทนาของเบอร์นั้นให้อัตโนมัติเพื่อคุยต่อเนื่องในครั้งถัดไป
      </div>
    );
  }
  const visibleSessions = showAllSessions ? active.sessions : active.sessions.slice(0, 2);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5">
        {callers.map((c) => (
          <button
            key={c.phone}
            type="button"
            onClick={() => onSelect(c.phone)}
            className={`cc-btn h-8 rounded-lg px-2.5 font-mono tabular-nums ${active.phone === c.phone ? "cc-btn--tone tone-live" : ""}`}
          >
            <span>{formatPhone(c.phone)}</span>
            <span className="opacity-70">({c.totalCalls})</span>
          </button>
        ))}
      </div>

      <div className="cc-inset p-3.5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="font-mono text-sm font-bold leading-none tabular-nums cc-text">{formatPhone(active.phone)}</div>
            <div className="mt-1.5 inline-flex flex-wrap items-center gap-1 text-[11px] leading-none cc-dim">
              <span>โทรมาแล้ว</span>
              <span className="tabular-nums">{active.totalCalls}</span>
              <span>ครั้ง • ล่าสุด</span>
              <span className="tabular-nums">{formatDateTime(active.lastCallAt)}</span>
            </div>
          </div>
          <span className="cc-chip tone-ai">
            <Bot className="h-3 w-3" />
            <span>จำบริบทต่อเนื่อง</span>
          </span>
        </div>

        <div className="space-y-3">
          {visibleSessions.map((sess) => (
            <div key={sess.id} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium leading-none cc-dim">
                  <span>รอบสนทนา</span>
                  <span className="tabular-nums">{formatDateTime(sess.startedAt)}</span>
                </span>
                <button type="button" onClick={() => onOpenLog(sess.id)} className="cc-chip tone-ai">
                  <Sparkles className="h-3 w-3" />
                  <span>ดูผล QA</span>
                </button>
              </div>
              {sess.messages.length === 0 ? (
                <div className="text-[11px] italic cc-dim">ไม่มีข้อความถอดเสียงในรอบนี้</div>
              ) : (
                sess.messages.slice(-4).map((m, idx) => (
                  <div
                    key={`${sess.id}-${idx}`}
                    className={`px-2.5 py-1.5 text-xs leading-relaxed ${
                      m.role === "caller" ? "cc-bubble" : `cc-quote ${m.role === "agent" ? "tone-live" : "tone-ai"}`
                    }`}
                  >
                    <span className="font-semibold">
                      {m.role === "caller" ? "ผู้โทร: " : m.role === "agent" ? "เจ้าหน้าที่: " : "J.A.R.V.I.S: "}
                    </span>
                    <span>{m.text}</span>
                  </div>
                ))
              )}
            </div>
          ))}
          {active.sessions.length > 2 && (
            <button type="button" onClick={() => setShowAllSessions((v) => !v)} className="cc-btn h-8 w-full text-xs">
              {showAllSessions ? "ย่อรอบสนทนา" : `ดูรอบสนทนาทั้งหมด (+${active.sessions.length - 2} รอบ)`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function HistoryList({ history, onSelect }: { history: CallHistoryEntry[]; onSelect: (phone: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  if (history.length === 0) {
    return <div className="cc-empty px-4 py-10 text-center text-xs">ยังไม่มีประวัติสายเข้าในรอบนี้</div>;
  }
  const visible = expanded ? history : history.slice(0, 6);
  return (
    <div className="space-y-2">
      {visible.map((item) => {
        const status = callStatusMeta(item.status);
        const isMissed = status.tone === "danger";
        return (
          <button key={item.id} type="button" onClick={() => onSelect(item.number)} className={`cc-log tone-${status.tone}`}>
            <span className="cc-icon-tile h-8 w-8">
              {isMissed ? <PhoneMissed className="h-3.5 w-3.5" /> : <PhoneIncoming className="h-3.5 w-3.5" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-mono text-xs font-semibold leading-none tabular-nums cc-text">{formatPhone(item.number)}</span>
              <span className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px] leading-none cc-dim">
                <span className="tabular-nums">{formatDateTime(item.at)}</span>
                <span>•</span>
                {item.status === "answered" ? (
                  <>
                    <span>คุย</span>
                    <span className="font-mono tabular-nums">{formatSeconds(item.durationSec)}</span>
                  </>
                ) : (
                  <span>{status.label}</span>
                )}
              </span>
            </span>
            <Activity className="h-3.5 w-3.5 cc-dim" />
          </button>
        );
      })}
      {history.length > 6 && (
        <button type="button" onClick={() => setExpanded((v) => !v)} className="cc-btn h-8 w-full text-xs">
          {expanded ? "ย่อประวัติสายเข้า" : `ดูทั้งหมด (+${history.length - 6} สาย)`}
        </button>
      )}
    </div>
  );
}
