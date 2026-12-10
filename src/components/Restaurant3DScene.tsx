"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import {
  BellRing,
  Bot,
  Camera,
  CheckCircle2,
  Compass,
  Expand,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Plus,
  RotateCw,
  Shrink,
  Sparkles,
  UserCheck,
  Users,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { TableAlertEvent } from "@/lib/voice-alert";

export type TableLiveState = "available" | "booked" | "arriving_soon" | "overdue" | "seated";

export interface Restaurant3DTable {
  id: string;
  name: string;
  zone: string;
  zoneLabel: string;
  capacity: number;
  highlight?: string;
  features?: string[];
  status: "available" | "booked" | "seated";
  liveState?: TableLiveState;
  minutesUntil?: number | null;
  arrivalHint?: string;
  activeBooking: {
    id: string;
    customerName: string;
    phone: string;
    startTime: string;
    endTime: string;
    partySize: number;
    status: "confirmed" | "seated" | "completed" | "cancelled" | "no_show";
    source: "ai_phone" | "manual";
    note: string;
  } | null;
}

export interface Restaurant3DStats {
  totalTables: number;
  availableCount: number;
  bookedCount: number;
  arrivingSoonCount?: number;
  overdueCount?: number;
  seatedCount: number;
  todayBookings: number;
  totalGuests: number;
}

export interface Restaurant3DSceneProps {
  tables: Restaurant3DTable[];
  stats?: Restaurant3DStats;
  lastUpdated?: string;
  latestEvent?: TableAlertEvent | null;
  pendingAlerts?: TableAlertEvent[];
  onAcknowledgeAlert?: (id: string) => void;
  onAcknowledgeAllAlerts?: () => void;
  onReplayAlertVoice?: (alert: TableAlertEvent) => void;
  voiceAlertEnabled?: boolean;
  onToggleVoiceAlert?: () => void;
  theme: "light" | "dark";
  readOnly?: boolean;
  selectedTableId?: string | null;
  onSelectTable?: (tableId: string | null) => void;
  onBookTable?: (tableId: string) => void;
  onPatchStatus?: (bookingId: string, nextStatus: "seated" | "completed" | "cancelled", label: string) => void;
  busyId?: string | null;
}

interface BurstParticle {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
}

interface TransientEffect {
  group: THREE.Group;
  ring1: THREE.Mesh;
  ring1Mat: THREE.MeshBasicMaterial;
  ring2: THREE.Mesh;
  ring2Mat: THREE.MeshBasicMaterial;
  particles: BurstParticle[];
  particleMat: THREE.MeshBasicMaterial;
  tableId: string;
  elapsed: number;
  duration: number;
}

const EVENT_COLORS: Record<string, { hex: number; css: string; label: string }> = {
  booked: { hex: 0xf59e0b, css: "#f59e0b", label: "จองโต๊ะใหม่" },
  cancelled: { hex: 0x10b981, css: "#10b981", label: "ยกเลิกจอง (ว่างแล้ว)" },
  seated: { hex: 0xef4444, css: "#ef4444", label: "เช็กอินกำลังทาน" },
  completed: { hex: 0x10b981, css: "#10b981", label: "เช็กบิล (ว่างแล้ว)" },
  no_show: { hex: 0xec4899, css: "#ec4899", label: "ไม่มาตามนัด" },
};

type CameraPresetId = "overview" | "indoor" | "outdoor" | "vip" | "top";

interface CameraPreset {
  id: CameraPresetId;
  label: string;
  position: [number, number, number];
  target: [number, number, number];
}

const CAMERA_PRESETS: CameraPreset[] = [
  { id: "overview", label: "ภาพรวม 3D", position: [16, 13.5, 16.5], target: [0, 0.6, -0.5] },
  { id: "indoor", label: "ในร้าน & ติดหน้าต่าง", position: [-5.5, 6.2, 12.2], target: [-4.6, 0.8, 1.8] },
  { id: "outdoor", label: "ระเบียงวิวสวน & บ่อปลา", position: [15.5, 7.2, 7.5], target: [6.8, 0.7, -0.4] },
  { id: "vip", label: "ห้อง VIP (ทีวี & คาราโอเกะ)", position: [-4.5, 7.4, 4.2], target: [-4.5, 0.9, -4.4] },
  { id: "top", label: "ผังมุมบน (Top-Down)", position: [0.2, 24.5, 2.0], target: [0, 0, -0.5] },
];

interface TablePlacement {
  x: number;
  z: number;
  w: number;
  d: number;
  round?: boolean;
  sofa?: boolean;
}

const TABLE_PLACEMENTS: Record<string, TablePlacement> = {
  T01: { x: -8.8, z: 3.7, w: 1.5, d: 1.3 },
  T02: { x: -5.2, z: 3.7, w: 1.5, d: 1.3 },
  T03: { x: -0.8, z: 3.5, w: 2.1, d: 1.45 },
  T04: { x: -5.2, z: 0.6, w: 2.0, d: 1.45 },
  T05: { x: -8.8, z: 0.3, w: 2.1, d: 1.4, sofa: true },
  T06: { x: -0.8, z: 0.4, w: 2.8, d: 1.5 },
  T07: { x: 4.8, z: 3.7, w: 1.55, d: 1.55, round: true },
  T08: { x: 8.6, z: 3.4, w: 2.1, d: 1.45 },
  T09: { x: 5.0, z: -0.3, w: 2.1, d: 1.45 },
  T10: { x: 6.8, z: -4.6, w: 2.9, d: 1.55 },
  V01: { x: -7.6, z: -4.4, w: 3.2, d: 1.7 },
  V02: { x: -1.4, z: -4.4, w: 4.2, d: 1.85 },
};

export const LIVE_STATE_META: Record<
  TableLiveState,
  { hex: number; css: string; label: string; tone: string; pulse: boolean }
> = {
  available: { hex: 0x10b981, css: "#10b981", label: "ว่าง", tone: "tone-in", pulse: false },
  booked: { hex: 0xeab308, css: "#eab308", label: "จองแล้ว", tone: "tone-held", pulse: false },
  arriving_soon: { hex: 0xf97316, css: "#f97316", label: "ใกล้ถึงเวลา", tone: "tone-held", pulse: true },
  overdue: { hex: 0xec4899, css: "#ec4899", label: "เลยเวลานัด", tone: "tone-danger", pulse: true },
  seated: { hex: 0xef4444, css: "#ef4444", label: "ไม่ว่าง • กำลังทาน", tone: "tone-danger", pulse: false },
};

export function resolveLiveState(t: Pick<Restaurant3DTable, "status" | "liveState">): TableLiveState {
  if (t.liveState && t.liveState in LIVE_STATE_META) return t.liveState;
  if (t.status === "seated") return "seated";
  if (t.status === "booked") return "booked";
  return "available";
}

interface TableRig {
  id: string;
  group: THREE.Group;
  ringMat: THREE.MeshStandardMaterial;
  padMat: THREE.MeshBasicMaterial;
  coverMat: THREE.MeshStandardMaterial;
  beaconMesh: THREE.Mesh;
  beaconMat: THREE.MeshStandardMaterial;
  reservedCard: THREE.Mesh;
  guestGroup: THREE.Group;
  labelSprite: THREE.Sprite;
  labelTex: THREE.CanvasTexture | null;
  liveState: TableLiveState;
  isSelected: boolean;
  lastKey: string;
}

interface FlyState {
  active: boolean;
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  elapsed: number;
  duration: number;
}

function drawBadgeTexture(
  id: string,
  capacity: number,
  liveState: TableLiveState,
  arrivalHint: string,
  isAiBooked: boolean,
  isSelected: boolean
): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 400;
  canvas.height = 136;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const meta = LIVE_STATE_META[liveState];

    // Background pill
    ctx.fillStyle = "rgba(15, 23, 42, 0.93)";
    ctx.strokeStyle = isSelected ? "#38bdf8" : meta.css;
    ctx.lineWidth = isSelected ? 7 : 5;
    roundRect(ctx, 8, 10, 384, 114, 22);
    ctx.fill();
    ctx.stroke();

    // Bold left color bar strip for instant glance recognition
    ctx.fillStyle = meta.css;
    roundRect(ctx, 16, 20, 14, 94, 7);
    ctx.fill();

    // Table ID + seat count (Row 1)
    ctx.fillStyle = "#f8fafc";
    ctx.font = "700 30px system-ui, -apple-system, 'Segoe UI', sans-serif";
    ctx.textBaseline = "middle";
    ctx.fillText(`${id}`, 42, 42);

    ctx.fillStyle = "#cbd5e1";
    ctx.font = "600 22px system-ui, -apple-system, 'Segoe UI', sans-serif";
    ctx.fillText(`${capacity} ที่นั่ง`, 112, 42);

    // Status pill top-right
    const statusLabel = liveState === "seated" ? "ไม่ว่าง" : meta.label;
    ctx.font = "700 20px system-ui, -apple-system, 'Segoe UI', sans-serif";
    const statusW = Math.min(138, Math.max(76, ctx.measureText(statusLabel).width + 22));
    const statusX = isAiBooked ? 384 - statusW - 86 : 384 - statusW;
    ctx.fillStyle = meta.css;
    roundRect(ctx, statusX, 22, statusW, 34, 12);
    ctx.fill();
    ctx.fillStyle = liveState === "booked" ? "#0f172a" : "#ffffff";
    ctx.textAlign = "center";
    ctx.fillText(statusLabel, statusX + statusW / 2, 40);
    ctx.textAlign = "left";

    if (isAiBooked) {
      ctx.fillStyle = "#7c3aed";
      roundRect(ctx, 304, 22, 78, 34, 12);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.fillText("AI จอง", 343, 40);
      ctx.textAlign = "left";
    }

    // Arrival hint / subline (Row 2)
    ctx.fillStyle = liveState === "available" ? "#a7f3d0" : "#fde68a";
    ctx.font = "600 21px system-ui, -apple-system, 'Segoe UI', sans-serif";
    const subText = (arrivalHint || meta.label).slice(0, 30);
    ctx.fillText(subText, 42, 92);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function createSignTexture(title: string, subtitle: string): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 160;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 6;
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);
    ctx.fillStyle = "#fde68a";
    ctx.font = "700 48px system-ui, -apple-system, 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(title, canvas.width / 2, 70);
    ctx.fillStyle = "#bae6fd";
    ctx.font = "600 26px system-ui, -apple-system, 'Segoe UI', sans-serif";
    ctx.fillText(subtitle, canvas.width / 2, 118);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildChairMesh(woodMat: THREE.Material, cushionMat: THREE.Material): THREE.Group {
  const g = new THREE.Group();
  const seat = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.07, 0.46), cushionMat);
  seat.position.y = 0.44;
  seat.castShadow = true;
  seat.receiveShadow = true;
  g.add(seat);

  const back = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.44, 0.06), woodMat);
  back.position.set(0, 0.68, -0.2);
  back.castShadow = true;
  g.add(back);

  const legGeo = new THREE.CylinderGeometry(0.025, 0.02, 0.44, 8);
  const offsets: Array<[number, number]> = [
    [-0.18, -0.18],
    [0.18, -0.18],
    [-0.18, 0.18],
    [0.18, 0.18],
  ];
  for (const [lx, lz] of offsets) {
    const leg = new THREE.Mesh(legGeo, woodMat);
    leg.position.set(lx, 0.22, lz);
    leg.castShadow = true;
    g.add(leg);
  }
  return g;
}

function buildGuestSilhouette(shirtColor: number, skinColor = 0xf2c9a0): THREE.Group {
  const g = new THREE.Group();
  const torso = new THREE.Mesh(
    new THREE.CylinderGeometry(0.14, 0.18, 0.44, 12),
    new THREE.MeshStandardMaterial({ color: shirtColor, roughness: 0.65 })
  );
  torso.position.y = 0.68;
  torso.castShadow = true;
  g.add(torso);

  const head = new THREE.Mesh(
    new THREE.SphereGeometry(0.14, 14, 12),
    new THREE.MeshStandardMaterial({ color: skinColor, roughness: 0.55 })
  );
  head.position.y = 1.03;
  head.castShadow = true;
  g.add(head);
  return g;
}

export function Restaurant3DScene({
  tables,
  stats,
  lastUpdated,
  latestEvent = null,
  pendingAlerts = [],
  onAcknowledgeAlert,
  onAcknowledgeAllAlerts,
  onReplayAlertVoice,
  voiceAlertEnabled = true,
  onToggleVoiceAlert,
  theme,
  readOnly = false,
  selectedTableId = null,
  onSelectTable,
  onBookTable,
  onPatchStatus,
  busyId = null,
}: Restaurant3DSceneProps) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const lastPlayedEventIdRef = useRef<string>("");
  const effectsRef = useRef<TransientEffect[]>([]);
  const [activePreset, setActivePreset] = useState<CameraPresetId>("overview");
  const [autoRotate, setAutoRotate] = useState<boolean>(true);
  const [autoTour, setAutoTour] = useState<boolean>(false);
  const [expanded, setExpanded] = useState<boolean>(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [pseudoFullscreen, setPseudoFullscreen] = useState<boolean>(false);
  const [webglError, setWebglError] = useState<string | null>(null);

  const inFullscreen = isFullscreen || pseudoFullscreen;

  const tablesRef = useRef<Restaurant3DTable[]>(tables);
  tablesRef.current = tables;
  const selectedIdRef = useRef<string | null>(selectedTableId);
  selectedIdRef.current = selectedTableId;
  const onSelectRef = useRef(onSelectTable);
  onSelectRef.current = onSelectTable;

  const sceneRefs = useRef<{
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    rigs: Map<string, TableRig>;
    fly: FlyState;
    sunLight: THREE.DirectionalLight;
    hemiLight: THREE.HemisphereLight;
    indoorLamps: THREE.PointLight[];
    gardenLamp: THREE.PointLight;
    karaokeSpot: THREE.PointLight;
  } | null>(null);

  const triggerFly = useCallback((pos: [number, number, number], target: [number, number, number], duration = 0.95) => {
    const sr = sceneRefs.current;
    if (!sr) return;
    sr.fly = {
      active: true,
      startPos: sr.camera.position.clone(),
      endPos: new THREE.Vector3(...pos),
      startTarget: sr.controls.target.clone(),
      endTarget: new THREE.Vector3(...target),
      elapsed: 0,
      duration,
    };
  }, []);

  const handleSelectPreset = useCallback(
    (presetId: CameraPresetId) => {
      const preset = CAMERA_PRESETS.find((p) => p.id === presetId);
      if (!preset) return;
      setActivePreset(presetId);
      triggerFly(preset.position, preset.target, 0.95);
    },
    [triggerFly]
  );

  // Native Fullscreen + CSS fixed fallback + Escape key handling
  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement && document.fullscreenElement === sectionRef.current);
      setIsFullscreen(active);
      if (!active) {
        setPseudoFullscreen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPseudoFullscreen(false);
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Lock body scroll in viewport fullscreen fallback
  useEffect(() => {
    if (!inFullscreen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [inFullscreen]);

  const toggleFullscreen = useCallback(() => {
    if (inFullscreen) {
      setPseudoFullscreen(false);
      setIsFullscreen(false);
      if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
        void document.exitFullscreen().catch(() => {});
      }
      return;
    }
    setPseudoFullscreen(true);
    const el = sectionRef.current;
    if (el && typeof el.requestFullscreen === "function") {
      try {
        const p = el.requestFullscreen();
        if (p && typeof p.catch === "function") {
          p.catch(() => {});
        }
      } catch {
        // viewport fullscreen is already active
      }
    }
  }, [inFullscreen]);

  // Focus camera when selectedTableId changes externally
  useEffect(() => {
    if (!selectedTableId) return;
    const place = TABLE_PLACEMENTS[selectedTableId];
    if (!place) return;
    const offsetX = place.x >= 2 ? 4.4 : 4.2;
    const offsetZ = place.z >= 0 ? 4.8 : 5.2;
    triggerFly([place.x + offsetX, 5.2, place.z + offsetZ], [place.x, 0.75, place.z], 0.85);
  }, [selectedTableId, triggerFly]);

  // Sync Auto-Rotate toggle with OrbitControls
  useEffect(() => {
    if (sceneRefs.current) {
      sceneRefs.current.controls.autoRotate = autoRotate;
    }
  }, [autoRotate]);

  // Auto Camera Tour timer
  useEffect(() => {
    if (!autoTour) return;
    const timer = setInterval(() => {
      setActivePreset((prev) => {
        const idx = CAMERA_PRESETS.findIndex((p) => p.id === prev);
        const next = CAMERA_PRESETS[(idx + 1) % CAMERA_PRESETS.length];
        triggerFly(next.position, next.target, 1.35);
        return next.id;
      });
    }, 6500);
    return () => clearInterval(timer);
  }, [autoTour, triggerFly]);

  // Update theme lighting & sky without recreating scene
  useEffect(() => {
    const sr = sceneRefs.current;
    if (!sr) return;
    const isDark = theme === "dark";
    const bgHex = isDark ? 0x0b1322 : 0xcfe7e2;
    sr.scene.background = new THREE.Color(bgHex);
    sr.scene.fog = new THREE.FogExp2(bgHex, isDark ? 0.011 : 0.0085);
    sr.sunLight.intensity = isDark ? 1.05 : 2.35;
    sr.sunLight.color.setHex(isDark ? 0x93c5fd : 0xfff5e4);
    sr.hemiLight.intensity = isDark ? 0.48 : 0.75;
    for (const lamp of sr.indoorLamps) {
      lamp.intensity = isDark ? 3.2 : 1.35;
    }
    sr.gardenLamp.intensity = isDark ? 3.4 : 1.1;
    sr.karaokeSpot.intensity = isDark ? 2.8 : 1.2;
  }, [theme]);

  // Update all 12 live table rigs whenever tables or selection changes
  useEffect(() => {
    const sr = sceneRefs.current;
    if (!sr) return;
    for (const tbl of tables) {
      const rig = sr.rigs.get(tbl.id);
      if (!rig) continue;
      const liveState = resolveLiveState(tbl);
      const meta = LIVE_STATE_META[liveState];
      const isSelected = selectedTableId === tbl.id;
      const isAiBooked = Boolean(tbl.activeBooking && tbl.activeBooking.source === "ai_phone");
      const hintText = tbl.arrivalHint || meta.label;

      rig.liveState = liveState;
      rig.isSelected = isSelected;

      rig.ringMat.color.setHex(isSelected ? 0x38bdf8 : meta.hex);
      rig.ringMat.emissive.setHex(isSelected ? 0x0284c7 : meta.hex);
      rig.ringMat.emissiveIntensity = isSelected ? 1.35 : liveState === "available" ? 0.65 : 1.05;

      rig.padMat.color.setHex(isSelected ? 0x38bdf8 : meta.hex);
      rig.padMat.opacity = liveState === "available" ? 0.16 : 0.34;

      rig.coverMat.color.setHex(meta.hex);
      rig.coverMat.emissive.setHex(meta.hex);
      rig.coverMat.emissiveIntensity = liveState === "available" ? 0.18 : 0.42;

      rig.beaconMat.color.setHex(meta.hex);
      rig.beaconMat.emissive.setHex(meta.hex);
      rig.reservedCard.visible = liveState === "booked" || liveState === "arriving_soon" || liveState === "overdue";
      rig.guestGroup.visible = liveState === "seated";

      const key = `${tbl.id}|${tbl.capacity}|${liveState}|${hintText}|${isAiBooked ? 1 : 0}|${isSelected ? 1 : 0}`;
      if (rig.lastKey !== key) {
        rig.lastKey = key;
        const nextTex = drawBadgeTexture(tbl.id, tbl.capacity, liveState, hintText, isAiBooked, isSelected);
        const sprMat = rig.labelSprite.material as THREE.SpriteMaterial;
        const oldTex = rig.labelTex;
        sprMat.map = nextTex;
        sprMat.needsUpdate = true;
        rig.labelTex = nextTex;
        if (oldTex) oldTex.dispose();
      }
    }
  }, [tables, selectedTableId]);

  // Spawn 3D Dual Shockwave + Sparkle Confetti + Camera Fly whenever a real-time event fires
  const spawnTableEffect = useCallback((tableId: string, kind: string) => {
    const sr = sceneRefs.current;
    const place = TABLE_PLACEMENTS[tableId];
    if (!sr || !place) return;
    const evColor = (EVENT_COLORS[kind] || EVENT_COLORS.booked).hex;

    const fxGroup = new THREE.Group();
    fxGroup.position.set(place.x, 0.09, place.z);

    const ringGeo = new THREE.RingGeometry(0.8, 1.05, 36);
    const ring1Mat = new THREE.MeshBasicMaterial({
      color: evColor,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring1 = new THREE.Mesh(ringGeo, ring1Mat);
    ring1.rotation.x = -Math.PI / 2;
    ring1.position.y = 0.05;
    fxGroup.add(ring1);

    const ring2Mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring2 = new THREE.Mesh(ringGeo, ring2Mat);
    ring2.rotation.x = -Math.PI / 2;
    ring2.position.y = 0.06;
    fxGroup.add(ring2);

    const particleGeo = new THREE.OctahedronGeometry(0.085, 0);
    const particleMat = new THREE.MeshBasicMaterial({
      color: evColor,
      transparent: true,
      opacity: 1,
    });
    const particles: BurstParticle[] = [];
    for (let i = 0; i < 22; i++) {
      const ang = (i / 22) * Math.PI * 2 + (i % 3) * 0.25;
      const spd = 1.2 + (i % 4) * 0.45;
      const mesh = new THREE.Mesh(particleGeo, particleMat);
      mesh.position.set(Math.cos(ang) * 0.25, 0.95, Math.sin(ang) * 0.25);
      fxGroup.add(mesh);
      particles.push({
        mesh,
        vx: Math.cos(ang) * spd,
        vy: 3.1 + (i % 5) * 0.45,
        vz: Math.sin(ang) * spd,
      });
    }

    sr.scene.add(fxGroup);
    effectsRef.current.push({
      group: fxGroup,
      ring1,
      ring1Mat,
      ring2,
      ring2Mat,
      particles,
      particleMat,
      tableId,
      elapsed: 0,
      duration: 2.35,
    });
  }, []);

  useEffect(() => {
    if (!latestEvent?.id || latestEvent.id === lastPlayedEventIdRef.current) return;
    lastPlayedEventIdRef.current = latestEvent.id;
    spawnTableEffect(latestEvent.tableId, latestEvent.kind);
    const place = TABLE_PLACEMENTS[latestEvent.tableId];
    if (place) {
      const offsetX = place.x >= 2 ? 4.8 : 4.5;
      const offsetZ = place.z >= 0 ? 5.2 : 5.6;
      triggerFly([place.x + offsetX, 5.6, place.z + offsetZ], [place.x, 0.75, place.z], 0.9);
    }
  }, [latestEvent, spawnTableEffect, triggerFly]);

  // Build Three.js Scene + RoomEnvironment + PMREMGenerator + AnimationMixer once on mount
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    } catch {
      setWebglError("เบราว์เซอร์ไม่รองรับ WebGL สำหรับแสดงผลร้านอาหาร 3D");
      return;
    }

    const width = Math.max(320, container.clientWidth);
    const height = Math.max(320, container.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";
    renderer.domElement.style.cursor = "grab";
    container.appendChild(renderer.domElement);

    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envRT = pmremGenerator.fromScene(roomEnv, 0.04);
    roomEnv.dispose();

    const scene = new THREE.Scene();
    const initDark = theme === "dark";
    const initBg = initDark ? 0x0b1322 : 0xcfe7e2;
    scene.background = new THREE.Color(initBg);
    scene.fog = new THREE.FogExp2(initBg, initDark ? 0.011 : 0.0085);
    scene.environment = envRT.texture;

    const camera = new THREE.PerspectiveCamera(40, width / height, 0.5, 140);
    camera.position.set(...CAMERA_PRESETS[0].position);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(...CAMERA_PRESETS[0].target);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.enablePan = true;
    controls.maxPolarAngle = Math.PI / 2 - 0.06;
    controls.minDistance = 4.5;
    controls.maxDistance = 36;
    controls.autoRotate = autoRotate;
    controls.autoRotateSpeed = 0.75;
    controls.update();

    const hemiLight = new THREE.HemisphereLight(0xf8fafc, 0x475569, initDark ? 0.48 : 0.75);
    scene.add(hemiLight);

    const sunLight = new THREE.DirectionalLight(initDark ? 0x93c5fd : 0xfff5e4, initDark ? 1.05 : 2.35);
    sunLight.position.set(16, 22, 14);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(2048, 2048);
    sunLight.shadow.camera.near = 2;
    sunLight.shadow.camera.far = 65;
    sunLight.shadow.camera.left = -16;
    sunLight.shadow.camera.right = 16;
    sunLight.shadow.camera.top = 14;
    sunLight.shadow.camera.bottom = -14;
    sunLight.shadow.bias = -0.0005;
    scene.add(sunLight);

    const root = new THREE.Group();
    scene.add(root);

    // Base Plinth & Floors
    const plinth = new THREE.Mesh(
      new THREE.BoxGeometry(24.2, 0.75, 15.2),
      new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.75, metalness: 0.1 })
    );
    plinth.position.set(0, -0.375, -0.5);
    plinth.receiveShadow = true;
    root.add(plinth);

    const indoorFloor = new THREE.Mesh(
      new THREE.BoxGeometry(13.4, 0.08, 12.6),
      new THREE.MeshStandardMaterial({ color: 0xd9b382, roughness: 0.55 })
    );
    indoorFloor.position.set(-4.6, 0.04, -0.8);
    indoorFloor.receiveShadow = true;
    root.add(indoorFloor);

    const vipFloor = new THREE.Mesh(
      new THREE.BoxGeometry(13.0, 0.09, 4.9),
      new THREE.MeshStandardMaterial({ color: 0x312e81, roughness: 0.85 })
    );
    vipFloor.position.set(-4.6, 0.05, -4.45);
    vipFloor.receiveShadow = true;
    root.add(vipFloor);

    const gardenLawn = new THREE.Mesh(
      new THREE.BoxGeometry(9.6, 0.06, 14.0),
      new THREE.MeshStandardMaterial({ color: 0x3f7d47, roughness: 0.92 })
    );
    gardenLawn.position.set(6.8, 0.03, -0.6);
    gardenLawn.receiveShadow = true;
    root.add(gardenLawn);

    const timberDeck = new THREE.Mesh(
      new THREE.BoxGeometry(6.8, 0.09, 10.6),
      new THREE.MeshStandardMaterial({ color: 0x92623a, roughness: 0.72 })
    );
    timberDeck.position.set(6.4, 0.06, 0.6);
    timberDeck.receiveShadow = true;
    root.add(timberDeck);

    // Walls, Glass Windows, Bar, TV/Karaoke, Koi Pond, Garden Trees
    const wallMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.65 });
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4, metalness: 0.5 });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x93c5fd,
      transparent: true,
      opacity: 0.28,
      roughness: 0.08,
      metalness: 0.05,
      transmission: 0.4,
    });

    const rearWall = new THREE.Mesh(new THREE.BoxGeometry(13.4, 3.1, 0.22), wallMat);
    rearWall.position.set(-4.6, 1.55, -7.0);
    rearWall.castShadow = true;
    rearWall.receiveShadow = true;
    root.add(rearWall);

    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.22, 3.1, 12.6), wallMat);
    leftWall.position.set(-11.2, 1.55, -0.8);
    leftWall.castShadow = true;
    leftWall.receiveShadow = true;
    root.add(leftWall);

    const signTex = createSignTexture("BC Bistro & Call Center", "J.A.R.V.I.S รับจองโต๊ะ 24 ชม.");
    const signMesh = new THREE.Mesh(
      new THREE.BoxGeometry(5.2, 1.3, 0.14),
      new THREE.MeshStandardMaterial({ map: signTex, roughness: 0.35 })
    );
    signMesh.position.set(-4.6, 2.35, -6.82);
    root.add(signMesh);

    const vipGlass = new THREE.Mesh(new THREE.BoxGeometry(10.8, 2.6, 0.08), glassMat);
    vipGlass.position.set(-4.6, 1.35, -2.0);
    root.add(vipGlass);
    const vipMidWall = new THREE.Mesh(new THREE.BoxGeometry(0.2, 2.8, 4.9), wallMat);
    vipMidWall.position.set(-4.5, 1.4, -4.45);
    vipMidWall.castShadow = true;
    root.add(vipMidWall);

    const frontGlass = new THREE.Mesh(new THREE.BoxGeometry(12.8, 2.5, 0.08), glassMat);
    frontGlass.position.set(-4.6, 1.35, 5.45);
    root.add(frontGlass);
    for (const mx of [-11.0, -7.0, -3.0, 1.8]) {
      const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.14, 2.8, 0.16), frameMat);
      mullion.position.set(mx, 1.4, 5.45);
      mullion.castShadow = true;
      root.add(mullion);
    }
    const sideGlass = new THREE.Mesh(new THREE.BoxGeometry(0.08, 2.5, 7.2), glassMat);
    sideGlass.position.set(2.05, 1.35, 1.8);
    root.add(sideGlass);

    const barMat = new THREE.MeshStandardMaterial({ color: 0x451a03, roughness: 0.5 });
    const barCounter = new THREE.Mesh(new THREE.BoxGeometry(0.95, 1.05, 3.4), barMat);
    barCounter.position.set(-10.35, 0.55, 2.1);
    barCounter.castShadow = true;
    barCounter.receiveShadow = true;
    root.add(barCounter);

    const tv1 = new THREE.Mesh(
      new THREE.BoxGeometry(2.2, 1.2, 0.1),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, emissive: 0x1d4ed8, emissiveIntensity: 0.45 })
    );
    tv1.position.set(-7.6, 1.85, -6.78);
    root.add(tv1);

    const tv2 = new THREE.Mesh(
      new THREE.BoxGeometry(2.8, 1.35, 0.1),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, emissive: 0x9333ea, emissiveIntensity: 0.55 })
    );
    tv2.position.set(-1.4, 1.85, -6.78);
    root.add(tv2);

    const pondBorder = new THREE.Mesh(
      new THREE.CylinderGeometry(1.75, 1.85, 0.22, 28),
      new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.85 })
    );
    pondBorder.position.set(9.1, 0.12, -0.7);
    pondBorder.receiveShadow = true;
    root.add(pondBorder);

    const pondWater = new THREE.Mesh(
      new THREE.CylinderGeometry(1.52, 1.52, 0.24, 28),
      new THREE.MeshPhysicalMaterial({ color: 0x0284c7, roughness: 0.1, transmission: 0.35, opacity: 0.9, transparent: true })
    );
    pondWater.position.set(9.1, 0.13, -0.7);
    root.add(pondWater);

    for (const [px, pz] of [
      [3.5, -6.2],
      [10.2, -6.2],
      [3.5, -2.8],
      [10.2, -2.8],
    ]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 2.9, 0.18), barMat);
      post.position.set(px, 1.45, pz);
      post.castShadow = true;
      root.add(post);
    }
    for (const pz of [-6.2, -4.5, -2.8]) {
      const beam = new THREE.Mesh(new THREE.BoxGeometry(6.9, 0.14, 0.16), barMat);
      beam.position.set(6.85, 2.9, pz);
      beam.castShadow = true;
      root.add(beam);
    }

    const bulbMat = new THREE.MeshStandardMaterial({
      color: 0xfef08a,
      emissive: 0xfbbf24,
      emissiveIntensity: 1.6,
    });
    for (let i = 0; i < 6; i++) {
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.08, 10, 10), bulbMat);
      bulb.position.set(4.1 + i * 1.1, 2.75, 2.6 + Math.sin(i) * 0.25);
      root.add(bulb);
    }

    const treeMeshes: THREE.Group[] = [];
    for (const [tx, tz, sc] of [
      [10.5, 4.6, 1.05],
      [10.6, -5.8, 1.15],
      [3.2, 4.9, 0.85],
    ]) {
      const tree = new THREE.Group();
      tree.position.set(tx, 0.05, tz);
      const trunk = new THREE.Mesh(
        new THREE.CylinderGeometry(0.14 * sc, 0.2 * sc, 1.4 * sc, 8),
        barMat
      );
      trunk.position.y = 0.7 * sc;
      trunk.castShadow = true;
      tree.add(trunk);

      const leaves = new THREE.Group();
      leaves.position.y = 1.65 * sc;
      const crown1 = new THREE.Mesh(
        new THREE.DodecahedronGeometry(0.75 * sc, 1),
        new THREE.MeshStandardMaterial({ color: 0x22c55e, roughness: 0.78 })
      );
      crown1.castShadow = true;
      leaves.add(crown1);
      tree.add(leaves);
      treeMeshes.push(leaves);
      root.add(tree);
    }

    const lamp1 = new THREE.PointLight(0xffedd5, initDark ? 3.2 : 1.35, 16, 1.6);
    lamp1.position.set(-7.0, 2.9, 2.0);
    scene.add(lamp1);
    const lamp2 = new THREE.PointLight(0xffedd5, initDark ? 3.2 : 1.35, 16, 1.6);
    lamp2.position.set(-1.5, 2.9, 2.0);
    scene.add(lamp2);
    const gardenLamp = new THREE.PointLight(0xfde68a, initDark ? 3.4 : 1.1, 18, 1.6);
    gardenLamp.position.set(6.8, 3.0, 0.5);
    scene.add(gardenLamp);
    const karaokeSpot = new THREE.PointLight(0xc084fc, initDark ? 2.8 : 1.2, 12, 1.6);
    karaokeSpot.position.set(-4.5, 2.8, -4.4);
    scene.add(karaokeSpot);

    // Build all 12 Interactive Tables + Vivid Status Rigs
    const woodTopMat = new THREE.MeshStandardMaterial({ color: 0x92400e, roughness: 0.45, metalness: 0.05 });
    const vipTopMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.25, metalness: 0.35 });
    const chairWoodMat = new THREE.MeshStandardMaterial({ color: 0x78350f, roughness: 0.55 });
    const chairCushionMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.65 });
    const legMetalMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4, metalness: 0.6 });
    const sofaMat = new THREE.MeshStandardMaterial({ color: 0x0f766e, roughness: 0.72 });

    const rigs = new Map<string, TableRig>();
    const clickableMeshes: THREE.Object3D[] = [];
    const guestColors = [0x38bdf8, 0xf472b6, 0xa78bfa, 0x34d399, 0xfbbf24, 0xfb7185];

    const seedTables: Restaurant3DTable[] =
      tablesRef.current.length > 0
        ? tablesRef.current
        : Object.keys(TABLE_PLACEMENTS).map((id) => ({
            id,
            name: id,
            zone: id.startsWith("V") ? "vip" : Number(id.slice(1)) >= 7 ? "outdoor" : "indoor",
            zoneLabel: "",
            capacity: id === "V02" ? 12 : id === "V01" ? 8 : id === "T06" || id === "T10" ? 6 : id === "T01" || id === "T02" || id === "T07" ? 2 : 4,
            status: "available" as const,
            liveState: "available" as const,
            arrivalHint: "พร้อมรับลูกค้าทันที",
            activeBooking: null,
          }));

    for (const tbl of seedTables) {
      const place = TABLE_PLACEMENTS[tbl.id];
      if (!place) continue;

      const liveState = resolveLiveState(tbl);
      const meta = LIVE_STATE_META[liveState];

      const group = new THREE.Group();
      group.position.set(place.x, 0.08, place.z);
      group.userData.tableId = tbl.id;
      root.add(group);

      // 1. Floor glow pad + thick outer halo ring
      const radius = Math.max(place.w, place.d) * 0.7;
      const padMat = new THREE.MeshBasicMaterial({
        color: meta.hex,
        transparent: true,
        opacity: liveState === "available" ? 0.16 : 0.34,
        depthWrite: false,
      });
      const pad = new THREE.Mesh(new THREE.CircleGeometry(radius * 0.9, 32), padMat);
      pad.rotation.x = -Math.PI / 2;
      pad.position.y = 0.018;
      group.add(pad);

      const ringMat = new THREE.MeshStandardMaterial({
        color: meta.hex,
        emissive: meta.hex,
        emissiveIntensity: liveState === "available" ? 0.65 : 1.05,
        roughness: 0.25,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(radius * 0.82, radius * 1.02, 32), ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.028;
      group.add(ring);

      // Hit mesh for pointer click
      const hitMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius, 1.7, 16),
        new THREE.MeshBasicMaterial({ visible: false })
      );
      hitMesh.position.y = 0.85;
      hitMesh.userData.tableId = tbl.id;
      group.add(hitMesh);
      clickableMeshes.push(hitMesh);

      // 2. Tabletop frame + vivid colored tablecloth overlay
      const topMat = tbl.zone === "vip" ? vipTopMat : woodTopMat;
      const tabletop = place.round
        ? new THREE.Mesh(new THREE.CylinderGeometry(place.w * 0.52, place.w * 0.52, 0.09, 24), topMat)
        : new THREE.Mesh(new THREE.BoxGeometry(place.w, 0.09, place.d), topMat);
      tabletop.position.y = 0.76;
      tabletop.castShadow = true;
      tabletop.receiveShadow = true;
      tabletop.userData.tableId = tbl.id;
      group.add(tabletop);
      clickableMeshes.push(tabletop);

      const coverMat = new THREE.MeshStandardMaterial({
        color: meta.hex,
        emissive: meta.hex,
        emissiveIntensity: liveState === "available" ? 0.18 : 0.42,
        roughness: 0.4,
        transparent: true,
        opacity: 0.9,
      });
      const cover = place.round
        ? new THREE.Mesh(new THREE.CylinderGeometry(place.w * 0.44, place.w * 0.44, 0.025, 24), coverMat)
        : new THREE.Mesh(new THREE.BoxGeometry(place.w * 0.86, 0.025, place.d * 0.82), coverMat);
      cover.position.y = 0.815;
      cover.userData.tableId = tbl.id;
      group.add(cover);
      clickableMeshes.push(cover);

      // Legs
      if (place.round) {
        const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.28, 0.74, 14), legMetalMat);
        pedestal.position.y = 0.37;
        pedestal.castShadow = true;
        group.add(pedestal);
      } else {
        const lx = place.w * 0.42;
        const lz = place.d * 0.38;
        for (const [px, pz] of [
          [-lx, -lz],
          [lx, -lz],
          [-lx, lz],
          [lx, lz],
        ]) {
          const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.035, 0.74, 8), legMetalMat);
          leg.position.set(px, 0.37, pz);
          leg.castShadow = true;
          group.add(leg);
        }
      }

      // Chairs, Sofa & Guests
      const guestGroup = new THREE.Group();
      group.add(guestGroup);
      const seatCount = Math.max(2, Math.min(8, Math.round(tbl.capacity / (tbl.capacity >= 8 ? 2 : 1))));
      const sidePerEdge = Math.max(1, Math.floor(seatCount / 2));

      if (place.sofa) {
        const sofaBase = new THREE.Mesh(new THREE.BoxGeometry(place.w * 1.05, 0.44, 0.58), sofaMat);
        sofaBase.position.set(0, 0.22, -place.d * 0.62);
        sofaBase.castShadow = true;
        group.add(sofaBase);
        const sofaBack = new THREE.Mesh(new THREE.BoxGeometry(place.w * 1.05, 0.48, 0.14), sofaMat);
        sofaBack.position.set(0, 0.56, -place.d * 0.85);
        sofaBack.castShadow = true;
        group.add(sofaBack);
      }

      for (let i = 0; i < sidePerEdge; i++) {
        const xPos = sidePerEdge === 1 ? 0 : ((i / (sidePerEdge - 1)) - 0.5) * (place.w * 0.68);
        const chF = buildChairMesh(chairWoodMat, chairCushionMat);
        chF.position.set(xPos, 0, place.d * 0.62);
        chF.rotation.y = Math.PI;
        group.add(chF);

        const gF = buildGuestSilhouette(guestColors[(i * 2) % guestColors.length]);
        gF.position.set(xPos, 0, place.d * 0.58);
        guestGroup.add(gF);

        if (!place.sofa) {
          const chB = buildChairMesh(chairWoodMat, chairCushionMat);
          chB.position.set(xPos, 0, -place.d * 0.62);
          group.add(chB);
        }

        const gB = buildGuestSilhouette(guestColors[(i * 2 + 1) % guestColors.length]);
        gB.position.set(xPos, 0, -place.d * 0.58);
        guestGroup.add(gB);
      }

      guestGroup.visible = liveState === "seated";

      // Reserved pyramid marker on tabletop
      const reservedCard = new THREE.Mesh(
        new THREE.ConeGeometry(0.18, 0.26, 4),
        new THREE.MeshStandardMaterial({ color: 0xfef08a, emissive: 0xf59e0b, emissiveIntensity: 0.7 })
      );
      reservedCard.position.set(0, 0.94, 0);
      reservedCard.rotation.y = Math.PI / 4;
      reservedCard.visible = liveState === "booked" || liveState === "arriving_soon" || liveState === "overdue";
      group.add(reservedCard);

      // Animated diamond status beacon
      const beaconMat = new THREE.MeshStandardMaterial({
        color: meta.hex,
        emissive: meta.hex,
        emissiveIntensity: 0.95,
        roughness: 0.2,
      });
      const beaconMesh = new THREE.Mesh(new THREE.OctahedronGeometry(0.17, 0), beaconMat);
      beaconMesh.name = `beacon_${tbl.id}`;
      beaconMesh.position.set(0, 1.56, 0);
      group.add(beaconMesh);

      // 2-row high-contrast Sprite Badge
      const isAiBooked = Boolean(tbl.activeBooking && tbl.activeBooking.source === "ai_phone");
      const hintText = tbl.arrivalHint || meta.label;
      const tex = drawBadgeTexture(tbl.id, tbl.capacity, liveState, hintText, isAiBooked, selectedIdRef.current === tbl.id);
      const labelSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
      labelSprite.position.set(0, 2.34, 0);
      labelSprite.scale.set(2.75, 0.94, 1);
      labelSprite.userData.tableId = tbl.id;
      group.add(labelSprite);
      clickableMeshes.push(labelSprite);

      rigs.set(tbl.id, {
        id: tbl.id,
        group,
        ringMat,
        padMat,
        coverMat,
        beaconMesh,
        beaconMat,
        reservedCard,
        guestGroup,
        labelSprite,
        labelTex: tex,
        liveState,
        isSelected: selectedIdRef.current === tbl.id,
        lastKey: `${tbl.id}|${tbl.capacity}|${liveState}|${hintText}|${isAiBooked ? 1 : 0}|${selectedIdRef.current === tbl.id ? 1 : 0}`,
      });
    }

    // Keyframe Animations (webgl_animation_keyframes AnimationMixer)
    const animatedRoot = new THREE.Group();
    root.add(animatedRoot);

    const fanMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.5, roughness: 0.35 });
    const fans: THREE.Group[] = [];
    for (const [fx, fz] of [
      [-6.8, 1.8],
      [-2.2, 1.8],
    ]) {
      const fan = new THREE.Group();
      fan.name = `fan_${fans.length}`;
      fan.position.set(fx, 3.05, fz);
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.14, 12), fanMat);
      fan.add(hub);
      for (let b = 0; b < 4; b++) {
        const blade = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.03, 0.18), fanMat);
        blade.position.set(Math.cos((b * Math.PI) / 2) * 0.65, 0, Math.sin((b * Math.PI) / 2) * 0.65);
        blade.rotation.y = -(b * Math.PI) / 2;
        fan.add(blade);
      }
      fans.push(fan);
      animatedRoot.add(fan);
    }

    const koiGroup = new THREE.Group();
    koiGroup.name = "koi_school";
    koiGroup.position.set(9.1, 0.25, -0.7);
    const koiColors = [0xf97316, 0xfef3c7, 0xef4444];
    for (let k = 0; k < 3; k++) {
      const koi = new THREE.Mesh(
        new THREE.ConeGeometry(0.08, 0.32, 8),
        new THREE.MeshStandardMaterial({ color: koiColors[k], roughness: 0.3 })
      );
      const ang = (k * Math.PI * 2) / 3;
      const rad = 0.6 + k * 0.22;
      koi.position.set(Math.cos(ang) * rad, 0, Math.sin(ang) * rad);
      koi.rotation.x = Math.PI / 2;
      koi.rotation.z = ang;
      koiGroup.add(koi);
    }
    animatedRoot.add(koiGroup);

    const jarvisBot = new THREE.Group();
    jarvisBot.name = "jarvis_host_bot";
    const botBody = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.28, 0.72, 16),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, metalness: 0.25, roughness: 0.25 })
    );
    botBody.position.y = 0.44;
    botBody.castShadow = true;
    jarvisBot.add(botBody);
    const botHead = new THREE.Mesh(
      new THREE.SphereGeometry(0.22, 16, 12),
      new THREE.MeshStandardMaterial({ color: 0x0ea5e9, emissive: 0x0284c7, emissiveIntensity: 0.65 })
    );
    botHead.position.y = 0.94;
    botHead.castShadow = true;
    jarvisBot.add(botHead);
    animatedRoot.add(jarvisBot);

    const tracks: THREE.KeyframeTrack[] = [];
    for (let i = 0; i < fans.length; i++) {
      tracks.push(new THREE.NumberKeyframeTrack(`fan_${i}.rotation[y]`, [0, 2, 4], [0, Math.PI, Math.PI * 2]));
    }
    tracks.push(new THREE.NumberKeyframeTrack("koi_school.rotation[y]", [0, 4, 8], [0, -Math.PI, -Math.PI * 2]));
    tracks.push(
      new THREE.VectorKeyframeTrack(
        "jarvis_host_bot.position",
        [0, 3, 6, 9, 12],
        [-3.0, 0.08, 2.0, 1.2, 0.08, 2.0, 1.2, 0.08, -0.9, -3.0, 0.08, -0.9, -3.0, 0.08, 2.0]
      )
    );
    treeMeshes.forEach((tr, idx) => {
      tr.name = `tree_crown_${idx}`;
      tracks.push(
        new THREE.NumberKeyframeTrack(`tree_crown_${idx}.rotation[z]`, [0, 2.5, 5], [-0.04, 0.04, -0.04])
      );
    });

    const mixer = new THREE.AnimationMixer(animatedRoot);
    mixer.clipAction(new THREE.AnimationClip("RestaurantAmbient", -1, tracks)).play();

    const beaconTracks: THREE.KeyframeTrack[] = [];
    let bi = 0;
    for (const rig of rigs.values()) {
      const phase = (bi % 4) * 0.25;
      beaconTracks.push(
        new THREE.NumberKeyframeTrack(
          `beacon_${rig.id}.position[y]`,
          [0, 0.75 + phase * 0.2, 1.5 + phase * 0.2, 2.4],
          [1.52, 1.72, 1.48, 1.52]
        )
      );
      bi += 1;
    }
    const beaconMixer = new THREE.AnimationMixer(root);
    if (beaconTracks.length > 0) {
      beaconMixer.clipAction(new THREE.AnimationClip("BeaconBob", -1, beaconTracks)).play();
    }

    const fly: FlyState = {
      active: false,
      startPos: camera.position.clone(),
      endPos: camera.position.clone(),
      startTarget: controls.target.clone(),
      endTarget: controls.target.clone(),
      elapsed: 0,
      duration: 0.9,
    };

    sceneRefs.current = {
      scene,
      camera,
      controls,
      rigs,
      fly,
      sunLight,
      hemiLight,
      indoorLamps: [lamp1, lamp2],
      gardenLamp,
      karaokeSpot,
    };

    const onControlStart = () => {
      if (sceneRefs.current) sceneRefs.current.fly.active = false;
      renderer.domElement.style.cursor = "grabbing";
    };
    const onControlEnd = () => {
      renderer.domElement.style.cursor = "grab";
    };
    controls.addEventListener("start", onControlStart);
    controls.addEventListener("end", onControlEnd);

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downX = 0;
    let downY = 0;
    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(clickableMeshes, false);
      if (hits.length > 0) {
        const hitId = hits[0].object.userData?.tableId as string | undefined;
        if (hitId) onSelectRef.current?.(hitId);
      }
    };
    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);

    const ro = new ResizeObserver(() => {
      if (!container) return;
      const w = Math.max(320, container.clientWidth);
      const h = Math.max(320, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(container);

    const clock = new THREE.Clock();
    let totalElapsed = 0;
    let rafId = 0;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      const delta = Math.min(clock.getDelta(), 0.1);
      totalElapsed += delta;
      mixer.update(delta);
      beaconMixer.update(delta);

      // Pulse approaching / overdue tables vividly
      const pulseWave = 0.5 + 0.5 * Math.sin(totalElapsed * 5.2);
      for (const rig of rigs.values()) {
        if (LIVE_STATE_META[rig.liveState].pulse) {
          rig.ringMat.emissiveIntensity = 0.75 + pulseWave * 1.15;
          rig.coverMat.emissiveIntensity = 0.35 + pulseWave * 0.55;
          rig.padMat.opacity = 0.25 + pulseWave * 0.32;
          const sc = 0.95 + pulseWave * 0.32;
          rig.beaconMesh.scale.set(sc, sc, sc);
        } else {
          rig.beaconMesh.scale.set(1, 1, 1);
        }
      }

      // Update active shockwave, sparkle burst & table bounce animations
      const nextEffects: TransientEffect[] = [];
      for (const fx of effectsRef.current) {
        fx.elapsed += delta;
        const p = Math.min(1, fx.elapsed / fx.duration);
        const rig = rigs.get(fx.tableId);
        if (p < 1) {
          // Expanding dual rings
          const s1 = 0.7 + p * 2.5;
          fx.ring1.scale.set(s1, s1, 1);
          fx.ring1Mat.opacity = Math.max(0, 0.95 * (1 - p));
          const p2 = Math.max(0, (fx.elapsed - 0.2) / (fx.duration - 0.2));
          const s2 = 0.6 + p2 * 2.3;
          fx.ring2.scale.set(s2, s2, 1);
          fx.ring2Mat.opacity = p2 > 0 ? Math.max(0, 0.8 * (1 - p2)) : 0;

          // Sparkle fountain particles
          fx.particleMat.opacity = Math.max(0, 1 - Math.pow(p, 1.4));
          for (const pt of fx.particles) {
            pt.mesh.position.x += pt.vx * delta;
            pt.mesh.position.y += pt.vy * delta;
            pt.mesh.position.z += pt.vz * delta;
            pt.vy -= 5.8 * delta;
            if (pt.mesh.position.y < 0.1) {
              pt.mesh.position.y = 0.1;
              pt.vy *= -0.35;
            }
            pt.mesh.rotation.x += delta * 6;
            pt.mesh.rotation.y += delta * 5;
          }

          // Elastic table bounce during first 0.75s
          if (rig) {
            if (fx.elapsed < 0.75) {
              const bp = fx.elapsed / 0.75;
              const bounce = 1 + Math.sin(bp * Math.PI * 2.5) * 0.14 * (1 - bp);
              rig.group.scale.set(bounce, bounce, bounce);
            } else {
              rig.group.scale.set(1, 1, 1);
            }
          }
          nextEffects.push(fx);
        } else {
          if (rig) rig.group.scale.set(1, 1, 1);
          scene.remove(fx.group);
          fx.ring1.geometry.dispose();
          fx.ring1Mat.dispose();
          fx.ring2Mat.dispose();
          if (fx.particles[0]) fx.particles[0].mesh.geometry.dispose();
          fx.particleMat.dispose();
        }
      }
      effectsRef.current = nextEffects;

      const sr = sceneRefs.current;
      if (sr?.fly.active) {
        sr.fly.elapsed += delta;
        const rawT = Math.min(1, sr.fly.elapsed / Math.max(0.1, sr.fly.duration));
        const ease = 1 - Math.pow(1 - rawT, 3);
        camera.position.lerpVectors(sr.fly.startPos, sr.fly.endPos, ease);
        controls.target.lerpVectors(sr.fly.startTarget, sr.fly.endTarget, ease);
        if (rawT >= 1) sr.fly.active = false;
      }

      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      controls.removeEventListener("start", onControlStart);
      controls.removeEventListener("end", onControlEnd);
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      for (const fx of effectsRef.current) {
        scene.remove(fx.group);
        fx.ring1.geometry.dispose();
        fx.ring1Mat.dispose();
        fx.ring2Mat.dispose();
        if (fx.particles[0]) fx.particles[0].mesh.geometry.dispose();
        fx.particleMat.dispose();
      }
      effectsRef.current = [];
      controls.dispose();
      signTex.dispose();
      for (const rig of rigs.values()) {
        rig.labelTex?.dispose();
      }
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else if (mat) mat.dispose();
      });
      envRT.dispose();
      pmremGenerator.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
      sceneRefs.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedTable = useMemo(
    () => (selectedTableId ? tables.find((t) => t.id === selectedTableId) || null : null),
    [tables, selectedTableId]
  );

  const selectedState: TableLiveState = selectedTable ? resolveLiveState(selectedTable) : "available";

  return (
    <section
      ref={sectionRef}
      className={
        inFullscreen
          ? "fixed inset-0 z-[9999] flex h-[100dvh] w-[100vw] flex-col overflow-hidden p-4"
          : "cc-panel overflow-hidden p-4"
      }
      style={inFullscreen ? { background: "var(--cc-bg)" } : undefined}
    >
      {/* 3D Camera & Rotation HUD Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="cc-icon-tile tone-ai h-8 w-8">
            <Camera className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="leading-tight">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold cc-text">จำลองร้านอาหาร 3 มิติ (Three.js 3D)</h3>
              <span className="cc-chip tone-live">คลิกโต๊ะเพื่อส่องใกล้</span>
              {lastUpdated && (
                <span className="cc-chip tone-in font-mono tabular-nums">
                  <span className="cc-led cc-led--blink" />
                  <span>LIVE {lastUpdated}</span>
                </span>
              )}
            </div>
            <p className="text-[11px] cc-muted">ลากหมุนดูรอบร้านได้อิสระ • สีโต๊ะและป้ายอัปเดตเรียลไทม์อัตโนมัติ</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {CAMERA_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => handleSelectPreset(preset.id)}
              className={`cc-btn h-8 px-2.5 text-xs ${activePreset === preset.id ? "cc-btn--tone tone-live" : ""}`}
            >
              <Compass className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{preset.label}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => setAutoRotate((v) => !v)}
            className={`cc-btn h-8 px-2.5 text-xs ${autoRotate ? "cc-btn--tone tone-in" : ""}`}
            title="เปิด/ปิด การหมุนกล้องรอบร้านอัตโนมัติ"
          >
            <RotateCw className={`h-3.5 w-3.5 ${autoRotate ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>หมุน Auto</span>
          </button>
          <button
            type="button"
            onClick={() => setAutoTour((v) => !v)}
            className={`cc-btn h-8 px-2.5 text-xs ${autoTour ? "cc-btn--tone tone-ai" : ""}`}
            title="สลับมุมกล้องพาทัวร์อัตโนมัติทุก 6.5 วินาที"
          >
            {autoTour ? <Pause className="h-3.5 w-3.5" aria-hidden="true" /> : <Play className="h-3.5 w-3.5" aria-hidden="true" />}
            <span>ทัวร์มุมกล้อง</span>
          </button>
          {!inFullscreen && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="cc-btn h-8 px-2.5 text-xs"
              title={expanded ? "ย่อความสูงจอ 3D" : "ขยายความสูงจอ 3D"}
            >
              {expanded ? <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" /> : <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>{expanded ? "ย่อจอ" : "ขยายจอ"}</span>
            </button>
          )}
          {onToggleVoiceAlert && (
            <button
              type="button"
              onClick={onToggleVoiceAlert}
              className={`cc-btn h-8 px-2.5 text-xs ${voiceAlertEnabled ? "cc-btn--tone tone-held" : ""}`}
              title="เปิด/ปิด เสียงพูดแจ้งเตือนเมื่อมีการจองหรือยกเลิกโต๊ะ"
            >
              {voiceAlertEnabled ? <Volume2 className="h-3.5 w-3.5" aria-hidden="true" /> : <VolumeX className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>{voiceAlertEnabled ? "เสียงเตือนเปิด" : "ปิดเสียงเตือน"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => toggleFullscreen()}
            className={`cc-btn h-8 px-2.5 text-xs ${inFullscreen ? "cc-btn--tone tone-danger" : "cc-btn--tone tone-live"}`}
            title={inFullscreen ? "ออกจากโหมดเต็มจอ (ESC)" : "แสดงร้านอาหาร 3D เต็มหน้าจอ"}
          >
            {inFullscreen ? <Shrink className="h-3.5 w-3.5" aria-hidden="true" /> : <Expand className="h-3.5 w-3.5" aria-hidden="true" />}
            <span>{inFullscreen ? "ออกจากเต็มจอ" : "เต็มจอ"}</span>
          </button>
        </div>
      </div>

      {/* WebGL Canvas Container */}
      <div
        className={`relative w-full overflow-hidden rounded-xl transition-all duration-300 ${inFullscreen ? "min-h-0 flex-1" : ""}`}
        style={{
          height: inFullscreen ? undefined : expanded ? "640px" : "460px",
          border: "1px solid var(--cc-border)",
        }}
      >
        {webglError ? (
          <div className="cc-empty flex h-full items-center justify-center p-6 text-xs cc-muted">
            {webglError}
          </div>
        ) : (
          <div ref={mountRef} className="h-full w-full" aria-label="แบบจำลองร้านอาหาร 3 มิติ" />
        )}

        {/* 5-State Color Legend + Live Stats Overlay (Top-Left) */}
        <div
          className="pointer-events-none absolute left-3 top-3 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-1.5 rounded-xl px-2.5 py-1.5 backdrop-blur-md"
          style={{
            background: theme === "dark" ? "rgba(15, 23, 42, 0.84)" : "rgba(255, 255, 255, 0.90)",
            border: "1px solid var(--cc-border)",
          }}
        >
          {(["available", "booked", "arriving_soon", "overdue", "seated"] as TableLiveState[]).map((st) => {
            const meta = LIVE_STATE_META[st];
            const count =
              st === "available"
                ? stats?.availableCount
                : st === "booked"
                  ? stats?.bookedCount
                  : st === "arriving_soon"
                    ? stats?.arrivingSoonCount
                    : st === "overdue"
                      ? stats?.overdueCount
                      : stats?.seatedCount;
            return (
              <span
                key={st}
                className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                style={{
                  background: theme === "dark" ? "rgba(30, 41, 59, 0.85)" : "rgba(241, 245, 249, 0.95)",
                  color: theme === "dark" ? "#f8fafc" : "#0f172a",
                  border: `1.5px solid ${meta.css}`,
                }}
              >
                <span
                  className={`h-2.5 w-2.5 rounded-full ${meta.pulse ? "animate-ping" : ""}`}
                  style={{ backgroundColor: meta.css }}
                />
                <span>{meta.label}</span>
                {typeof count === "number" && <span className="tabular-nums opacity-85">({count})</span>}
              </span>
            );
          })}
        </div>

        {/* Pending Staff Acknowledge Overlay Banner (Top-Right — visible in Normal & Full Screen) */}
        {pendingAlerts.length > 0 && (
          <div
            className="cc-panel absolute right-3 top-14 z-10 w-[min(360px,calc(100%-1.5rem))] space-y-2 p-3 shadow-xl sm:top-3"
            style={{
              background: "var(--cc-drawer)",
              border: `2px solid ${(EVENT_COLORS[pendingAlerts[0].kind] || EVENT_COLORS.booked).css}`,
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <BellRing className="h-4 w-4 animate-bounce text-amber-500" aria-hidden="true" />
                <span className="text-xs font-bold cc-text">
                  แจ้งเตือนใหม่รอรับทราบ ({pendingAlerts.length})
                </span>
              </div>
              {pendingAlerts[0].source === "ai_phone" && (
                <span className="cc-chip tone-ai text-[10px]">
                  <Bot className="h-3 w-3" aria-hidden="true" />
                  <span>AI รับสาย</span>
                </span>
              )}
            </div>
            <div className="space-y-1 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className="inline-flex rounded-full px-2 py-0.5 text-[10px] font-bold text-white"
                  style={{ backgroundColor: (EVENT_COLORS[pendingAlerts[0].kind] || EVENT_COLORS.booked).css }}
                >
                  {(EVENT_COLORS[pendingAlerts[0].kind] || EVENT_COLORS.booked).label}
                </span>
                <span className="font-bold tabular-nums cc-text">โต๊ะ {pendingAlerts[0].tableId}</span>
                <span className="cc-muted">• {pendingAlerts[0].zoneLabel}</span>
              </div>
              <p className="tabular-nums cc-muted">
                {pendingAlerts[0].customerName ? `${pendingAlerts[0].customerName} • ` : ""}
                {pendingAlerts[0].partySize} ท่าน • {pendingAlerts[0].startTime} น.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {onReplayAlertVoice && (
                <button
                  type="button"
                  onClick={() => onReplayAlertVoice(pendingAlerts[0])}
                  className="cc-btn cc-btn--tone tone-held h-7 px-2 text-[11px]"
                >
                  <Volume2 className="h-3 w-3" aria-hidden="true" />
                  <span>ฟังเสียง</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  onSelectTable?.(pendingAlerts[0].tableId);
                  spawnTableEffect(pendingAlerts[0].tableId, pendingAlerts[0].kind);
                }}
                className="cc-btn h-7 px-2 text-[11px]"
              >
                <Compass className="h-3 w-3" aria-hidden="true" />
                <span>ส่องโต๊ะ</span>
              </button>
              {!readOnly && onAcknowledgeAlert && (
                <button
                  type="button"
                  onClick={() => onAcknowledgeAlert(pendingAlerts[0].id)}
                  className="cc-btn cc-btn--solid tone-in h-7 px-2.5 text-[11px]"
                >
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  <span>รับทราบแล้ว</span>
                </button>
              )}
              {!readOnly && pendingAlerts.length > 1 && onAcknowledgeAllAlerts && (
                <button
                  type="button"
                  onClick={onAcknowledgeAllAlerts}
                  className="cc-btn h-7 px-2 text-[11px]"
                >
                  รับทราบทั้งหมด
                </button>
              )}
            </div>
          </div>
        )}

        {/* Selected Table Inspector Card (Bottom-Left) */}
        {selectedTable && (
          <div
            className="cc-panel absolute bottom-3 left-3 z-10 w-[min(370px,calc(100%-1.5rem))] space-y-2.5 p-3.5 shadow-xl"
            style={{
              background: "var(--cc-drawer)",
              border: `2px solid ${LIVE_STATE_META[selectedState].css}`,
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-bold tabular-nums cc-text">{selectedTable.id}</span>
                <span className="cc-chip tone-idle">{selectedTable.zoneLabel}</span>
                <span className="cc-chip tone-live tabular-nums">
                  <Users className="h-3 w-3" aria-hidden="true" />
                  <span>{selectedTable.capacity} ที่นั่ง</span>
                </span>
                <span
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold"
                  style={{
                    backgroundColor: LIVE_STATE_META[selectedState].css,
                    color: selectedState === "booked" ? "#0f172a" : "#ffffff",
                  }}
                >
                  {LIVE_STATE_META[selectedState].label}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onSelectTable?.(null)}
                className="cc-btn h-7 w-7 px-0"
                aria-label="ปิดรายละเอียดโต๊ะ"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {selectedTable.arrivalHint && (
              <p className="text-xs font-semibold cc-text">{selectedTable.arrivalHint}</p>
            )}

            {selectedTable.features && selectedTable.features.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {selectedTable.features.map((feat) => (
                  <span key={feat} className="cc-chip tone-live text-[10px]">
                    <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>{feat}</span>
                  </span>
                ))}
              </div>
            )}

            {selectedTable.highlight && (
              <p className="text-xs leading-snug cc-muted">{selectedTable.highlight}</p>
            )}

            {selectedTable.activeBooking ? (
              <div
                className="rounded-lg p-2 text-xs"
                style={{ background: "var(--cc-inset)", border: "1px solid var(--cc-border)" }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold cc-text">{selectedTable.activeBooking.customerName}</span>
                  {selectedTable.activeBooking.source === "ai_phone" && (
                    <span className="cc-chip tone-ai text-[10px]">
                      <Bot className="h-3 w-3" aria-hidden="true" />
                      <span>AI จอง</span>
                    </span>
                  )}
                </div>
                <div className="mt-1 text-[11px] tabular-nums cc-muted">
                  เวลา {selectedTable.activeBooking.startTime}–{selectedTable.activeBooking.endTime} น. •{" "}
                  {selectedTable.activeBooking.partySize} ท่าน
                  {selectedTable.activeBooking.phone ? ` • ${selectedTable.activeBooking.phone}` : ""}
                </div>
              </div>
            ) : null}

            {!readOnly && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {selectedTable.status === "available" ? (
                  <button
                    type="button"
                    onClick={() => onBookTable?.(selectedTable.id)}
                    className="cc-btn cc-btn--solid tone-in h-8 px-3 text-xs"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>จองโต๊ะ {selectedTable.id}</span>
                  </button>
                ) : selectedTable.activeBooking ? (
                  <>
                    {selectedTable.activeBooking.status === "confirmed" && (
                      <button
                        type="button"
                        disabled={busyId === selectedTable.activeBooking.id}
                        onClick={() => onPatchStatus?.(selectedTable.activeBooking!.id, "seated", "เช็กอิน")}
                        className="cc-btn cc-btn--tone tone-ai h-8 px-2.5 text-xs"
                      >
                        <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>เช็กอิน</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyId === selectedTable.activeBooking.id}
                      onClick={() => onPatchStatus?.(selectedTable.activeBooking!.id, "completed", "เช็กบิลปล่อยว่าง")}
                      className="cc-btn cc-btn--tone tone-in h-8 px-2.5 text-xs"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>เช็กบิล (ว่าง)</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === selectedTable.activeBooking.id}
                      onClick={() => onPatchStatus?.(selectedTable.activeBooking!.id, "cancelled", "ยกเลิกจอง")}
                      className="cc-btn tone-danger h-8 px-2.5 text-xs"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>ยกเลิก</span>
                    </button>
                  </>
                ) : null}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
