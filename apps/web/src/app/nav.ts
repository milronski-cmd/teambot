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

export type NavGroup = "daily" | "work" | "team" | "manage";

export interface NavItem {
  to: NavPath;
  label: TKey;
  icon: LucideIcon;
  group: NavGroup;
}

export const NAV_GROUPS: { id: NavGroup; label?: TKey }[] = [
  { id: "daily" },
  { id: "work", label: "nav.groupWork" },
  { id: "team", label: "nav.groupTeam" },
  { id: "manage", label: "nav.groupManage" },
];

export const NAV: NavItem[] = [
  { to: "/", label: "nav.today", icon: Sun, group: "daily" },
  { to: "/inbox", label: "nav.inbox", icon: Inbox, group: "daily" },
  { to: "/chat", label: "nav.chat", icon: MessageSquare, group: "daily" },
  { to: "/runs", label: "nav.runs", icon: ListChecks, group: "work" },
  { to: "/decisions", label: "nav.decisions", icon: Gavel, group: "work" },
  { to: "/goals", label: "nav.goals", icon: Target, group: "work" },
  { to: "/routines", label: "nav.routines", icon: CalendarClock, group: "work" },
  { to: "/team", label: "nav.team", icon: Bot, group: "team" },
  { to: "/memory", label: "nav.memory", icon: Brain, group: "team" },
  { to: "/skills", label: "nav.skills", icon: BookOpen, group: "team" },
  { to: "/computers", label: "nav.computers", icon: Monitor, group: "manage" },
  { to: "/logins", label: "nav.logins", icon: KeyRound, group: "manage" },
  { to: "/settings", label: "nav.settings", icon: Settings, group: "manage" },
];
