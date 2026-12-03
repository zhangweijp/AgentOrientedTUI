/**
 * AgentAppsEditor — Toggle-switch editor for Agent apps
 *
 * UI mirrors ChatArea Apps popover: group toggle + per-item toggles
 */
import React, { useEffect, useState } from 'react';
import { AgentEditorModal, AgentToggleSwitch } from './AgentEditorModal.js';
import { useChatBridge } from '../../../ChatBridge.js';

interface AppEntry { name: string; label: string; source?: string; }

export interface AgentAppsEditorPanelProps {
    active: boolean;
    value: string[];
    onChange: (enabledApps: string[]) => void;
    autoSelectAllOnLoad?: boolean;
}

export const AgentAppsEditorPanel: React.FC<AgentAppsEditorPanelProps> = ({
    active, value, onChange, autoSelectAllOnLoad = false,
}) => {
    const bridge = useChatBridge();
    const [apps, setApps] = useState<AppEntry[]>([]);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        if (!active) return;
        let cancelled = false;
        (async () => {
            setLoading(true);
            try {
                const config = await bridge.getTrpcClient().apps.getConfig.query();
                if (cancelled) return;
                const entries: AppEntry[] = Object.entries(config as Record<string, any>).map(
                    ([k, v]) => ({ name: k, label: v?.name || k, source: v?.source }),
                );
                entries.sort((a, b) => a.name.localeCompare(b.name));
                setApps(entries);
                if (autoSelectAllOnLoad) {
                    onChange(entries.map(a => a.name));
                }
            } catch { /* skip */ }
            finally { if (!cancelled) setLoading(false); }
        })();
        return () => { cancelled = true; };
    }, [active, bridge, autoSelectAllOnLoad]); // eslint-disable-line react-hooks/exhaustive-deps

    const selectedSet = new Set(value);
    const toggle = (name: string) => {
        const next = new Set(value);
        if (next.has(name)) next.delete(name);
        else next.add(name);
        onChange(Array.from(next));
    };

    const anyEnabled = selectedSet.size > 0;
    const toggleAll = (checked: boolean) => onChange(checked ? apps.map(a => a.name) : []);
    const unavailable = value.filter(name => !apps.some(app => app.name === name));

    return (
        <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[13px] text-[var(--color-text-tertiary)]">
                    <span aria-hidden="true" className="inline-flex items-center justify-center w-4 h-4 rounded-full border border-[var(--mat-border)] text-[10px] leading-none">i</span>
                    <span>Enable TUI Apps for this agent.</span>
                </div>
                <AgentToggleSwitch checked={anyEnabled} onChange={toggleAll} />
            </div>
            {!loading && unavailable.length > 0 && (
                <p role="status" className="text-[13px] text-[var(--color-text-tertiary)]">
                    Unavailable app references: {unavailable.join(', ')}. Select the installed apps below to enable them.
                </p>
            )}
            {loading ? (
                <div className="py-6 text-center text-[14px] text-[var(--color-text-tertiary)]">Loading apps...</div>
            ) : apps.length === 0 ? (
                <div className="text-[13px] text-[var(--color-text-tertiary)]">No apps found</div>
            ) : (
                <div className="rounded-xl bg-[var(--mat-content-card-hover-bg)] p-2 space-y-1">
                    {apps.map(app => (
                        <label key={`app-${app.name}`} className="flex items-center justify-between gap-2 text-[13px] text-[var(--color-text-secondary)]">
                            <span className="truncate">{app.label}</span>
                            <AgentToggleSwitch checked={selectedSet.has(app.name)} onChange={() => toggle(app.name)} />
                        </label>
                    ))}
                </div>
            )}
        </div>
    );
};

export interface AgentAppsEditorProps {
    isOpen: boolean;
    onClose: () => void;
    value: string[];
    onSave: (enabledApps: string[]) => void;
}

export const AgentAppsEditor: React.FC<AgentAppsEditorProps> = ({
    isOpen, onClose, value, onSave,
}) => {
    const [draft, setDraft] = useState<string[]>(value);

    useEffect(() => {
        if (isOpen) setDraft([...value]);
    }, [isOpen, value]);

    const handleSave = () => { onSave(draft); onClose(); };

    return (
        <AgentEditorModal
            isOpen={isOpen}
            onClose={onClose}
            title="Apps"
            footer={
                <>
                    <button onClick={onClose} className="lg-btn hover:bg-[var(--mat-content-card-hover-bg)] px-4 py-2 rounded-xl text-[13px]">Cancel</button>
                    <button onClick={handleSave} className="lg-btn rounded-full bg-[var(--color-accent)] text-white border-transparent hover:bg-[var(--color-accent)]/90 px-6 py-2 text-[13px]">Save</button>
                </>
            }
        >
            <AgentAppsEditorPanel active={isOpen} value={draft} onChange={setDraft} />
        </AgentEditorModal>
    );
};
