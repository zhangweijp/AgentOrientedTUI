/**
 * AgentMcpEditor — MCP server & per-tool toggle editor
 *
 * UI mirrors the ChatArea MCP input-bar popover:
 *   ACTIVE section  → <details> per server with tool-level toggles
 *   INACTIVE section → greyed-out list with "Open Settings To Activate →"
 */
import React, { useEffect, useState } from 'react';
import { AgentEditorModal, AgentToggleSwitch } from './AgentEditorModal.js';
import { useChatBridge } from '../../../ChatBridge.js';
import { buildMcpToolItemKey, hasInvalidMcpToolKeys, isMcpToolItemKey, MCP_PERMISSION_RECONFIGURE } from '../../../../shared/source-control-keys.js';

interface McpTool { name: string; description: string; enabled: boolean; }
interface McpServer { name: string; connected: boolean; status?: string; tools: McpTool[]; }

export interface AgentMcpEditorPanelProps {
    active: boolean;
    value: string[];
    disabledTools: string[];
    onChange: (enabledMCPs: string[], disabledMcpTools: string[]) => void;
    needsRepair?: boolean;
    onOpenMcpSettings?: () => void;
    autoSelectConnectedOnLoad?: boolean;
}

export const AgentMcpEditorPanel: React.FC<AgentMcpEditorPanelProps> = ({
    active, value, disabledTools, onChange, needsRepair = false, onOpenMcpSettings, autoSelectConnectedOnLoad = false,
}) => {
    const bridge = useChatBridge();
    const [servers, setServers] = useState<McpServer[]>([]);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        if (!active) return;
        let cancelled = false;
        (async () => {
            setLoading(true);
            try {
                const runtime = await bridge.getTrpcClient().mcp.getRuntime.query();
                if (cancelled) return;
                const list: McpServer[] = Object.entries(runtime).map(([name, server]) => ({
                    name, connected: server.status === 'connected', status: server.status, tools: server.tools,
                }));
                setServers(list);
                const connected = new Set(list.filter(server => server.connected).map(server => server.name));
                if (autoSelectConnectedOnLoad) {
                    onChange(Array.from(connected), []);
                } else {
                    const filtered = value.filter(name => connected.has(name));
                    if (filtered.length !== value.length) {
                        onChange(filtered, disabledTools);
                    }
                }
            } catch {
                if (!cancelled) setServers([]);
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();
        return () => { cancelled = true; };
    }, [active, bridge, autoSelectConnectedOnLoad]); // eslint-disable-line react-hooks/exhaustive-deps

    const enabledServers = new Set(value);
    const disabledToolSet = new Set(disabledTools);

    const toggleServer = (name: string) => {
        const next = new Set(value);
        if (next.has(name)) next.delete(name);
        else next.add(name);
        onChange(Array.from(next), disabledTools);
    };

    const toggleTool = (serverName: string, toolName: string, nextEnabled: boolean) => {
        const next = new Set(disabledTools);
        const key = buildMcpToolItemKey(serverName, toolName);
        if (nextEnabled) next.delete(key);
        else next.add(key);
        onChange(value, Array.from(next));
    };

    const activeServers = servers.filter(s => s.connected);
    const inactiveServers = servers.filter(s => !s.connected);
    const anyEnabled = enabledServers.size > 0;
    const toggleAll = (checked: boolean) => onChange(checked ? activeServers.map(s => s.name) : [], disabledTools);

    return (
        <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[13px] text-[var(--color-text-tertiary)]">
                    <span aria-hidden="true" className="inline-flex items-center justify-center w-4 h-4 rounded-full border border-[var(--mat-border)] text-[10px] leading-none">i</span>
                    <span>Enable MCP servers and individual tools for this agent.</span>
                </div>
                <AgentToggleSwitch checked={anyEnabled} onChange={toggleAll} />
            </div>
            {needsRepair && <p role="alert" className="text-[12px] text-[var(--color-danger)]">{MCP_PERMISSION_RECONFIGURE}</p>}
            {loading ? (
                <div className="py-6 text-center text-[14px] text-[var(--color-text-tertiary)]">Loading MCP servers...</div>
            ) : servers.length === 0 ? (
                <div className="text-[13px] text-[var(--color-text-tertiary)]">No MCP servers configured</div>
            ) : (
                <div className="space-y-3 max-h-[380px] overflow-y-auto custom-scrollbar">
                    {activeServers.length > 0 && (
                        <div>
                            <div className="text-[12px] uppercase tracking-wide text-[var(--color-text-tertiary)] mb-1">Active</div>
                            <div className="space-y-2">
                                {activeServers.map(srv => {
                                    const srvEnabled = enabledServers.has(srv.name);
                                    return (
                                        <details key={srv.name} className="rounded-xl bg-[var(--mat-content-card-hover-bg)] p-2" open>
                                            <summary className="list-none cursor-pointer flex items-center justify-between gap-2">
                                                <div className="flex items-center gap-1.5 min-w-0">
                                                    <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-[var(--color-success)]" />
                                                    <span className="text-[12px] font-medium text-[var(--color-text-tertiary)] truncate">{srv.name}</span>
                                                </div>
                                                <AgentToggleSwitch checked={srvEnabled} onChange={() => toggleServer(srv.name)} />
                                            </summary>
                                            <div className={`mt-1 space-y-1 ${srvEnabled ? '' : 'opacity-45'}`}>
                                                {srv.tools.map(tool => {
                                                    const toolEnabled = tool.enabled && !disabledToolSet.has(buildMcpToolItemKey(srv.name, tool.name));
                                                    return (
                                                        <label key={`mcp-tool-${srv.name}-${tool.name}`} className="flex items-center justify-between gap-2 text-[13px] text-[var(--color-text-secondary)]">
                                                            <span className="truncate">{tool.name}</span>
                                                            <AgentToggleSwitch
                                                                checked={toolEnabled}
                                                                onChange={(v) => toggleTool(srv.name, tool.name, v)}
                                                                disabled={!srvEnabled || !tool.enabled}
                                                            />
                                                        </label>
                                                    );
                                                })}
                                                {srv.tools.length === 0 && (
                                                    <div className="text-[12px] text-[var(--color-text-tertiary)] py-1">No tools listed</div>
                                                )}
                                            </div>
                                        </details>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                    {inactiveServers.length > 0 && (
                        <div>
                            <div className="flex items-center justify-between mb-1">
                                <div className="text-[12px] uppercase tracking-wide text-[var(--color-text-tertiary)]">Inactive</div>
                                {onOpenMcpSettings && (
                                    <button type="button" onClick={onOpenMcpSettings}
                                        className="text-[12px] text-[var(--color-accent)] hover:underline">
                                        Open Settings To Activate →
                                    </button>
                                )}
                            </div>
                            <div className="rounded-xl bg-[var(--mat-content-card-hover-bg)] p-2 space-y-1.5 opacity-50">
                                {inactiveServers.map(srv => (
                                    <div key={srv.name} className="flex items-center gap-1.5 text-[13px] text-[var(--color-text-tertiary)]">
                                        <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-[var(--color-text-tertiary)]" />
                                        <span className="truncate">{srv.name}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export interface AgentMcpEditorProps {
    isOpen: boolean;
    onClose: () => void;
    value: string[];
    disabledTools: string[];
    onSave: (enabledMCPs: string[], disabledMcpTools: string[]) => void;
    onOpenMcpSettings?: () => void;
}

export const AgentMcpEditor: React.FC<AgentMcpEditorProps> = ({
    isOpen, onClose, value, disabledTools, onSave, onOpenMcpSettings,
}) => {
    const needsRepair = hasInvalidMcpToolKeys(disabledTools);
    const [enabledServers, setEnabledServers] = useState<string[]>(needsRepair ? [] : value);
    const [disabledToolList, setDisabledToolList] = useState<string[]>(
        Array.isArray(disabledTools) ? disabledTools.filter(isMcpToolItemKey) : [],
    );

    useEffect(() => {
        if (!isOpen) return;
        setEnabledServers(needsRepair ? [] : [...value]);
        setDisabledToolList(Array.isArray(disabledTools) ? disabledTools.filter(isMcpToolItemKey) : []);
    }, [isOpen, value, disabledTools, needsRepair]);

    const handleSave = () => {
        onSave(enabledServers, disabledToolList);
        onClose();
    };

    return (
        <AgentEditorModal
            isOpen={isOpen}
            onClose={onClose}
            title="MCP Servers"
            footer={
                <>
                    <button onClick={onClose} className="lg-btn hover:bg-[var(--mat-content-card-hover-bg)] px-4 py-2 rounded-xl text-[13px]">Cancel</button>
                    <button onClick={handleSave} className="lg-btn rounded-full bg-[var(--color-accent)] text-white border-transparent hover:bg-[var(--color-accent)]/90 px-6 py-2 text-[13px]">Save</button>
                </>
            }
        >
            <AgentMcpEditorPanel
                active={isOpen}
                value={enabledServers}
                disabledTools={disabledToolList}
                onChange={(nextServers, nextDisabledTools) => {
                    setEnabledServers(nextServers);
                    setDisabledToolList(nextDisabledTools);
                }}
                needsRepair={needsRepair}
                onOpenMcpSettings={onOpenMcpSettings ? () => { onClose(); onOpenMcpSettings(); } : undefined}
            />
        </AgentEditorModal>
    );
};
