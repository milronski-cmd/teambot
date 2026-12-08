// CONTRACT-PROPOSAL: the Api table types `:action` in /tasks/:id/:action, /skills/:id/:action and /learning/:id/:action
// as a free string. These are the actions the dashboard sends; proposed as enums in contracts.
export type TaskAction = "pause" | "resume" | "cancel";
export type SkillAction = "pin" | "unpin" | "enable" | "disable" | "promote" | "archive";
export type LearningAction = "accept" | "reject" | "rollback";
