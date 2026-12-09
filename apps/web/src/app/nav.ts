import {
  Bot,
  BookOpen,
  Brain,
  CalendarClock,
  Gavel,
  Inbox,
  KeyRound,
  ListChecks,
  MessageSquare,
  Monitor,
  Settings,
  Sun,
  Target,
  type LucideIcon,
} from "lucide-react";
import type { TKey } from "../i18n/i18n.tsx";

export type NavPath =
  | "/"
  | "/chat"
  | "/inbox"
  | "/team"
  | "/goals"
  | "/runs"
  | "/decisions"
  | "/skills"
  | "/memory"
  | "/routines"
  | "/computers"
  | "/logins"
  | "/settings";

export interface NavItem {
  to: NavPath;
  label: TKey;
  icon: LucideIcon;
  group: "work" | "knowledge" | "manage";
}

export const NAV: NavItem[] = [
  { to: "/", label: "nav.today", icon: Sun, group: "work" },
  { to: "/chat", label: "nav.chat", icon: MessageSquare, group: "work" },
  { to: "/inbox", label: "nav.inbox", icon: Inbox, group: "work" },
  { to: "/team", label: "nav.team", icon: Bot, group: "work" },
  { to: "/goals", label: "nav.goals", icon: Target, group: "work" },
  { to: "/runs", label: "nav.runs", icon: ListChecks, group: "work" },
  { to: "/decisions", label: "nav.decisions", icon: Gavel, group: "work" },
  { to: "/skills", label: "nav.skills", icon: BookOpen, group: "knowledge" },
  { to: "/memory", label: "nav.memory", icon: Brain, group: "knowledge" },
  { to: "/routines", label: "nav.routines", icon: CalendarClock, group: "knowledge" },
  { to: "/computers", label: "nav.computers", icon: Monitor, group: "manage" },
  { to: "/logins", label: "nav.logins", icon: KeyRound, group: "manage" },
  { to: "/settings", label: "nav.settings", icon: Settings, group: "manage" },
];
