/**
 * Runtime Configuration Types
 * 
 */

import type { ManagedRuntimeExecution } from '../runtime/managed-execution.js';
import type { WorkerConfig } from './domains/worker.config.js';
import type { AppExecutionBackend } from '../runtime/execution-backend.js';

/**
 * 完整运行时配置（所有字段必填）
 * 
 * 这是合并后的最终配置类型。
 */
export interface RuntimeConfig {
    readonly managedExecution?: ManagedRuntimeExecution;
    readonly worker: WorkerConfig;
    readonly executionBackends?: Readonly<Record<string, AppExecutionBackend>>;
}

/**
 * 用户输入配置（所有字段可选）
 * 
 * 使用 DeepPartial 允许嵌套部分覆盖。
 */
export type RuntimeConfigInput = DeepPartial<Omit<RuntimeConfig, 'executionBackends' | 'managedExecution'>> & Pick<RuntimeConfig, 'executionBackends' | 'managedExecution'>;

/**
 * DeepPartial 工具类型
 * 
 * 递归地将对象及其子属性设为可选。
 */
export type DeepPartial<T> = {
    [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};
