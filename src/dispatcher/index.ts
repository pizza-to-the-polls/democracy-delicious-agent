/**
 * Public API of the dispatcher module (issue #34).
 */

export {
  DEFAULT_CONCURRENCY_CAP,
  computeWorkerCount,
} from "./autoscaler.js";
export {
  ACTIVE_STATES,
  BACKLOG_STATES,
  DISPATCH_STATES,
  IllegalTransitionError,
  TERMINAL_STATES,
  canTransition,
  transition,
  type DispatchState,
} from "./state-machine.js";
export {
  DISPATCH_QUEUE_NAME,
  jobIdFor,
  type DispatchJobData,
} from "./job.js";
export {
  DuplicateDispatchError,
  DISPATCHES_SCHEMA_SQL,
  InMemoryDispatchStore,
  UnknownDispatchError,
  type DispatchRecord,
  type DispatchStore,
} from "./store.js";
export {
  DEFAULT_INTEGRATION_BRANCH,
  discoverCandidates,
  findIntegrationBranch,
  hasActivePR,
  type DiscoveredIssue,
  type DiscoverableIssue,
  type DiscoverablePullRequest,
  type IssueDiscoveryClient,
} from "./discovery.js";
export { IssuePoller, type IssuePollerDeps } from "./poller.js";
export { DispatchEnqueuer } from "./enqueuer.js";
export {
  DispatchConsumer,
  EcsRunTaskLauncher,
  LocalWorkerLauncher,
  StubEcsTaskLauncher,
  type DispatchJob,
  type EcsLaunchRequest,
  type EcsRunHandle,
  type EcsTaskLauncher,
} from "./consumer.js";
export {
  createDispatchQueue,
  InProcessQueue,
  type DispatchQueue,
  type DispatchQueueStats,
  type QueueBackendConfig,
  type ReservedDispatchJob,
} from "./queue.js";
export { DispatchWorker, type DispatchWorkerDeps } from "./worker.js";
export { startQueueBoard, type QueueBoardHandle, type QueueBoardOptions } from "./board.js";
export {
  SELF_REPOSITORY,
  buildDispatcher,
  isInFreezeWindow,
  resolveDispatchConfig,
  runDispatch,
  runDispatchCycle,
  type DispatchDeps,
  type DispatchOptions,
  type DispatcherComponents,
  type FreezeWindow,
  type FreezeWindowConfig,
  type ResolvedDispatchConfig,
} from "./dispatcher.js";
