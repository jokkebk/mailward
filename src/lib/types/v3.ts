export type Handling = 'trash' | 'archive' | 'label_todo' | 'leave';
export type Attention = 'act' | 'read' | 'glance' | 'none' | 'unclear';
export type Retention = 'keep' | 'disposable' | 'unclear';
export type Category = 'sales' | 'notification' | 'newsletter' | 'transaction' | 'conversation' | 'other';
export type Gap = 'sufficient' | 'more_body' | 'conversation' | 'attachment' | 'user_context';
export type ReviewKind = 'approve' | 'correct' | 'skip' | 'done';

export interface PreparedMessage {
  id: string;
  from: string;
  to: string;
  cc: string;
  replyTo: string;
  deliveredTo: string;
  subject: string;
  date: string;
  labels: string[];
  body: string;
  originalChars: number;
  retainedChars: number;
  clipped: boolean;
  missingBody: boolean;
  attachmentsNotRead: boolean;
  hasUnsubscribe: boolean;
  isCalendarInvite: boolean;
  attachments: { name: string; mime: string; inline?: boolean; calendar?: boolean }[];
  calendar?: { kind: 'response' | 'invitation' | 'update' | 'other'; eventTime: string | null; note: string | null; generatedDescription: boolean; responseOnly?: boolean; endsAt?: string | null; ended?: boolean | null };
  links: { label: string; url: string }[];
}

export interface Representation {
  version: 1 | 2 | 3;
  threadId: string;
  messageIds: string[];
  omittedUnread: number;
  historyNotFetched: true;
  messages: PreparedMessage[];
  unavailable: string[];
}

export interface ChoiceAnswer<T extends string = string> {
  type: 'choice';
  choice: T;
  probabilities: Record<T, number>;
  confidence: number;
}
export interface ScoreAnswer {
  type: 'score';
  score: number;
  probabilities: Record<string, number>;
  confidence: number;
}
export interface Assessment {
  category: ChoiceAnswer<Category>;
  attention: ChoiceAnswer<Attention>;
  retention: ChoiceAnswer<Retention>;
  urgency: ScoreAnswer;
  relevance: ScoreAnswer;
  gap: ChoiceAnswer<Gap>;
}

/** Deterministic evidence that a sender matters to the account holder. */
export interface RelationshipSignal {
  kind: 'sent_to' | 'thread_turns' | 'known_contact' | 'known_domain';
  count?: number;
  text: string;
}

/** Luna's independent handling choice for a Jev-assessed row. */
export interface SecondOpinion {
  kind: 'handling';
  /** todo | read | archive | trash */
  verdict: string;
  p: number;
  note: string | null;
  /** At or above the configured threshold; below it the choice is not counted. */
  confident: boolean;
  model: string;
}

export type Lane = 'needs_action' | 'worth_reading' | 'show_me' | 'decision' | 'cleanup';

/** One assessed thread as the review API returns it, joined with any submitted review. */
export interface ReviewItem {
  id: string;
  thread_id: string;
  assessment_source?: string | null;
  deterministic_rule?: string | null;
  deterministic_version?: number | null;
  /** Title and description of the recipe version that matched, for rule rows. */
  rule_title?: string | null;
  rule_description?: string | null;
  representation: Representation;
  answers: Assessment | null;
  proposed_action: Handling;
  final_action: Handling;
  lane: Lane;
  reason: string;
  priority: number;
  status: 'ready' | 'unresolved';
  error: string | null;
  created_at: number;
  model?: string;
  actual_model?: string | null;
  policy_id?: string;
  rubric_version?: number;
  review_kind: ReviewKind | null;
  review_disposition: Handling | null;
  review_final_disposition?: Handling | null;
  review_chip?: string | null;
  review_action_id: string | null;
  execution_status: string | null;
  action_status: string | null;
  review_error: string | null;
  /** Relationship signals for this run; empty when none. */
  signals?: RelationshipSignal[];
  second_opinion?: SecondOpinion | null;
}

/** The control that made a decision; stored on the review to see which controls earn their place. */
export const DECISION_VIA = ['button', 'key', 'suggestion_key', 'section_all', 'section_agreed', 'group', 'zone_agreed', 'all_agreed'] as const;
export type DecisionVia = typeof DECISION_VIA[number];

export interface ReviewDecision {
  assessmentId: string;
  via?: DecisionVia;
  disposition: Handling;
  kind: ReviewKind;
  finalDisposition?: Handling;
  acknowledged?: boolean;
  chip?: 'already_handled' | 'other_owner' | 'worth_reading' | 'actual_receipt' | 'show_before_clearing';
  note?: string;
}

/** One editable piece of the policy. Only enabled bodies reach Jev; titles are for people. */
export interface PolicyCard {
  id: string;
  title: string;
  body: string;
  enabled: boolean;
}

/** A field test, or a combination of tests. Text comparisons ignore case. */
export type RecipeCondition =
  | { field: string; equals?: string | number | boolean; matches?: string; contains?: string; in?: (string | number)[]; is?: boolean | null; shorterThan?: number; longerThan?: number }
  | { any: RecipeCondition[] }
  | { all: RecipeCondition[] }
  | { not: RecipeCondition };

/** A recipe is data, not code: metadata conditions plus the handling to propose. */
export interface RecipeSpec {
  key: string;
  title: string;
  description?: string;
  action: 'trash' | 'archive' | 'label_todo';
  /** TODO: needs_action (default) or worth_reading. Trash/Archive: show_before_clearing. */
  section?: 'needs_action' | 'worth_reading' | 'show_before_clearing';
  /** Handling after a TODO is done; defaults to archive. */
  then?: 'trash' | 'archive' | 'leave';
  reason?: string;
  /** "every" unread message must match (default), or "any" of them. */
  messages?: 'every' | 'any';
  /** Skip threads with missing, omitted or unavailable content (default true). */
  completeContentOnly?: boolean;
  match: RecipeCondition[];
}
