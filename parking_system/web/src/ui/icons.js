import {
  ArrowRight,
  Ban,
  Bike,
  Building2,
  Calendar,
  Camera,
  Car,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock,
  Compass,
  CreditCard,
  Download,
  Ellipsis,
  Eye,
  EyeOff,
  House,
  Info,
  Layers,
  List,
  Lock,
  MapPin,
  Menu,
  Pause,
  Play,
  Plus,
  QrCode,
  Receipt,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  Tag,
  TimerOff,
  Trash2,
  TrendingUp,
  TriangleAlert,
  Undo2,
  Upload,
  User,
  Wifi,
  WifiOff,
  Wrench,
  X,
  Zap,
} from "lucide";
import { raw } from "../utils/escape.js";

const LUCIDE_ICONS = {
  home: House,
  camera: Camera,
  calendar: Calendar,
  qr: QrCode,
  card: CreditCard,
  upi: Zap,
  receipt: Receipt,
  chart: TrendingUp,
  shield: Shield,
  lock: Lock,
  car: Car,
  bike: Bike,
  check: CircleCheck,
  x: CircleX,
  info: Info,
  alert: TriangleAlert,
  close: X,
  wrench: Wrench,
  clock: Clock,
  log: List,
  user: User,
  arrow: ArrowRight,
  menu: Menu,
  chevronLeft: ChevronLeft,
  chevronRight: ChevronRight,
  download: Download,
  upload: Upload,
  refresh: RefreshCw,
  eye: Eye,
  eyeOff: EyeOff,
  mapPin: MapPin,
  building: Building2,
  tag: Tag,
  sliders: SlidersHorizontal,
  layers: Layers,
  moreHorizontal: Ellipsis,
  plus: Plus,
  trash: Trash2,
  pause: Pause,
  play: Play,
  compass: Compass,
  bolt: Zap,
  online: Wifi,
  offline: WifiOff,
  ban: Ban,
  undo: Undo2,
  timerOff: TimerOff,
};

function escAttr(val) {
  return String(val)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function serializeLucideNode(node) {
  if (!Array.isArray(node)) return "";
  const [tag, attrs = {}, children] = node;
  if (!tag) return "";
  const attrStr = Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => ` ${escAttr(k)}="${escAttr(v)}"`)
    .join("");
  const inner = Array.isArray(children) ? children.map(serializeLucideNode).join("") : "";
  return inner ? `<${tag}${attrStr}>${inner}</${tag}>` : `<${tag}${attrStr}/>`;
}

function normalizeIconSize(rawSize) {
  const n = Number(rawSize);
  if (!Number.isFinite(n) || n <= 16) return 16;
  if (n <= 18) return 18;
  if (n <= 21) return 20;
  return 24;
}

export function iconSvg(name, { size = 18, className = "" } = {}) {
  const nodes = LUCIDE_ICONS[name] || LUCIDE_ICONS.shield;
  const s = normalizeIconSize(size);
  const clsAttr = className ? ` class="${escAttr(className)}"` : "";
  const inner = nodes.map(serializeLucideNode).join("");
  return raw(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"${clsAttr} aria-hidden="true">${inner}</svg>`
  );
}
