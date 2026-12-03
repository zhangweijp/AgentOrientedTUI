/**
 * AgentModelEditor — Model selector matching ChatArea Model popover
 *
 * Layout: (i) hint → "Current" badge → Search → Provider-group cards with click-to-select
 */
import React, { useEffect, useState } from 'react';
import { AgentEditorModal } from './AgentEditorModal.js';
import { useChatBridge } from '../../../ChatBridge.js';

interface ModelGroup { providerId: string; models: string[]; displayName?: string; }

export interface AgentModelEditorPanelProps {
    active: boolean;
    value: string;
    onChange: (modelId: string) => void;
    required?: boolean;
    onSwitchToModelTab?: () => void;
}

export const AgentModelEditorPanel: React.FC<AgentModelEditorPanelProps> = ({
    active, value, onChange, required = false, onSwitchToModelTab,
}) => {
    const bridge = useChatBridge();
    const [modelGroups, setModelGroups] = useState<ModelGroup[]>([]);
    const [loading, setLoading] = useState(true);
    const [searchQuery, setSearchQuery] = useState('');

    useEffect(() => {
        if (!active) return;
        setSearchQuery('');
        const load = async () => {
            setLoading(true);
            try {
                const trpc = bridge.getTrpcClient();
                const [configs, customProviders] = await Promise.all([
                    trpc.llmConfig.getAll.query(),
                    trpc.llmConfig.customProvidersList.query().catch(() => [] as Array<{ id: string; name: string }>),
                ]);
                const providerModels = new Map<string, Set<string>>();
                const providerDisplayNames = new Map<string, string>();
                for (const config of configs) {
                    if (!config.providerId || !config.model) continue;
                    if (!providerModels.has(config.providerId)) providerModels.set(config.providerId, new Set<string>());
                    providerModels.get(config.providerId)!.add(config.model);
                }
                for (const cp of customProviders) {
                    providerDisplayNames.set(cp.id, cp.name || cp.id);
                }
                await Promise.all([...providerModels].map(async ([providerId, models]) => {
                    if (providerId.startsWith('custom:')) return;
                    try {
                        for (const model of await trpc.modelRegistry.getModels.query({ providerId })) models.add(model.id);
                    } catch { /* Registry unavailable. */ }
                }));
                const groups: ModelGroup[] = [];
                for (const [providerId, models] of providerModels.entries()) {
                    if (models.size === 0) continue;
                    groups.push({ providerId, models: Array.from(models).sort(), displayName: providerDisplayNames.get(providerId) });
                }
                groups.sort((a, b) => a.providerId.localeCompare(b.providerId));
                setModelGroups(groups);
            } catch (err) {
                console.error('[AgentModelEditor] load err', err);
            } finally { setLoading(false); }
        };
        void load();
    }, [active, bridge]);

    const q = searchQuery.toLowerCase();
    const filteredGroups = modelGroups
        .map(g => ({
            ...g,
            models: g.models.filter(m =>
                m.toLowerCase().includes(q)
                || g.providerId.toLowerCase().includes(q)
                || (g.displayName ?? '').toLowerCase().includes(q)
            ),
        }))
        .filter(g => g.models.length > 0);

    return (
        <div className="flex flex-col gap-3">
            <div className="flex items-center gap-1.5 text-[13px] text-[var(--color-text-tertiary)]">
                <span aria-hidden="true" className="inline-flex items-center justify-center w-4 h-4 rounded-full border border-[var(--mat-border)] text-[10px] leading-none">i</span>
                <span>
                    Choose the default model for this agent.
                    {required && <> <span className="text-[var(--color-danger)]">*Required</span></>}
                </span>
            </div>

            {value && (
                <div className="flex items-center gap-2">
                    <span className="text-[12px] uppercase tracking-wide text-[var(--color-text-tertiary)]">Current</span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[var(--color-accent)]/10 text-[var(--color-accent)] text-[13px] font-mono">
                        ✓ {value}
                    </span>
                    <button
                        type="button"
                        onClick={() => onChange('')}
                        className="ml-auto text-[12px] text-[var(--color-text-tertiary)] hover:text-[var(--color-danger)]"
                    >
                        Clear
                    </button>
                </div>
            )}

            <input
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="Search models..."
                className="w-full bg-[var(--mat-content-card-bg)] border border-[var(--mat-border)] rounded-lg px-2.5 py-1.5 text-[14px] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]/40 focus:border-[var(--color-accent)]"
            />

            <div className="max-h-[280px] overflow-y-auto space-y-2 pr-0.5 custom-scrollbar">
                {loading ? (
                    <div className="text-center text-[14px] text-[var(--color-text-tertiary)] py-4">Loading models...</div>
                ) : modelGroups.length === 0 ? (
                    <div className="text-center text-[13px] text-[var(--color-text-tertiary)] py-4">
                        <p>No model providers configured.</p>
                        {onSwitchToModelTab && (
                            <button type="button" onClick={onSwitchToModelTab} className="mt-2 text-[var(--color-accent)] hover:underline text-[13px]">
                                Add Model Provider →
                            </button>
                        )}
                    </div>
                ) : filteredGroups.length === 0 ? (
                    <div className="text-center text-[14px] text-[var(--color-text-tertiary)] py-4">No models found</div>
                ) : filteredGroups.map(group => (
                    <div key={group.providerId} className="rounded-xl bg-[var(--mat-content-card-hover-bg)] p-2">
                        <div className="flex items-center gap-1.5 px-1 pb-1">
                            <div className="text-[12px] uppercase tracking-wide text-[var(--color-text-tertiary)]">
                                {group.displayName || group.providerId}
                            </div>
                            {group.providerId.startsWith('custom:') && (
                                <span className="px-1 py-0.5 rounded text-[9px] font-bold uppercase tracking-[0.04em] bg-[var(--color-accent)]/15 text-[var(--color-accent)] border border-[var(--color-accent)]/20">
                                    Custom
                                </span>
                            )}
                        </div>
                        <div className="space-y-0.5">
                            {group.models.map(model => {
                                const fullId = `${group.providerId}:${model}`;
                                const selected = value === fullId;
                                return (
                                    <button
                                        key={model}
                                        type="button"
                                        onClick={() => onChange(fullId)}
                                        className={`w-full text-left text-[13px] font-mono px-2 py-1.5 rounded-md transition-colors ${
                                            selected
                                                ? 'bg-[var(--color-accent)]/15 text-[var(--color-accent)] font-medium'
                                                : 'text-[var(--color-text-secondary)] hover:bg-[var(--mat-content-card-bg)]'
                                        }`}
                                    >
                                        {selected && <span className="mr-1.5 text-[12px]">✓</span>}
                                        {model}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                ))}
            </div>

            {onSwitchToModelTab && modelGroups.length > 0 && (
                <button type="button" onClick={onSwitchToModelTab} className="self-start text-[13px] text-[var(--color-accent)] hover:underline">
                    Add Model Provider →
                </button>
            )}
        </div>
    );
};

export interface AgentModelEditorProps {
    isOpen: boolean;
    onClose: () => void;
    value: string;
    onSave: (modelId: string) => void;
}

export const AgentModelEditor: React.FC<AgentModelEditorProps> = ({
    isOpen, onClose, value, onSave,
}) => {
    const [draft, setDraft] = useState(value);

    useEffect(() => {
        if (isOpen) setDraft(value);
    }, [isOpen, value]);

    const handleSave = () => { onSave(draft); onClose(); };

    return (
        <AgentEditorModal
            isOpen={isOpen}
            onClose={onClose}
            title="Model"
            width="max-w-[500px]"
            footer={<>
                <button onClick={onClose} className="lg-btn hover:bg-[var(--mat-content-card-hover-bg)] px-4 py-2 rounded-xl text-[13px]">Cancel</button>
                <button onClick={handleSave} className="lg-btn rounded-full bg-[var(--color-accent)] text-white border-transparent hover:bg-[var(--color-accent)]/90 px-6 py-2 text-[13px]">Save</button>
            </>}
        >
            <AgentModelEditorPanel active={isOpen} value={draft} onChange={setDraft} />
        </AgentEditorModal>
    );
};
