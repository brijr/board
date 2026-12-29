import React, { useState } from "react";
import { cn } from "cn";
import type { AgentHookSummary } from "../../shared/types";
import { deleteAgentHook, errorText, saveAgentHook, testAgentHook } from "../api";
import { settingLine, settingNote } from "./SettingRow";
import { Button } from "./ui/button";
import { Field, FieldDescription, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

/** The agents Board wakes by calling a URL, because they don't run in T3. */
export function Webhooks({ hooks, onRefresh }: { hooks: AgentHookSummary[]; onRefresh: () => void }) {
  const [hookFormOpen, setHookFormOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const [hookAgent, setHookAgent] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookSecret, setHookSecret] = useState("");
  const [hookBusy, setHookBusy] = useState(false);
  const [testingAgent, setTestingAgent] = useState<string | null>(null);
  const [removingAgent, setRemovingAgent] = useState<string | null>(null);
  const [hookStatus, setHookStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  function openNewHook() {
    setEditingAgent(null);
    setHookAgent("");
    setHookUrl("");
    setHookSecret("");
    setHookStatus(null);
    setHookFormOpen(true);
  }

  function openEditHook(hook: AgentHookSummary) {
    setEditingAgent(hook.agent);
    setHookAgent(hook.agent);
    setHookUrl(hook.url);
    setHookSecret("");
    setHookStatus(null);
    setHookFormOpen(true);
  }

  async function handleSaveHook(e: React.FormEvent) {
    e.preventDefault();
    if (!hookAgent.trim() || !hookUrl.trim() || hookBusy) return;
    setHookBusy(true);
    setHookStatus(null);
    try {
      const trimmedSecret = hookSecret.trim();
      await saveAgentHook({
        agent: hookAgent.trim(),
        url: hookUrl.trim(),
        ...(trimmedSecret ? { secret: trimmedSecret } : editingAgent ? {} : {}),
      });
      setHookFormOpen(false);
      setEditingAgent(null);
      setHookAgent("");
      setHookUrl("");
      setHookSecret("");
      setHookStatus({ tone: "ok", text: `Saved the web hook for ${hookAgent.trim()}.` });
      onRefresh();
    } catch (err) {
      setHookStatus({ tone: "error", text: errorText(err) });
    } finally {
      setHookBusy(false);
    }
  }

  async function handleTestHook(agent: string) {
    if (testingAgent) return;
    setTestingAgent(agent);
    setHookStatus(null);
    try {
      const res = await testAgentHook(agent);
      setHookStatus({
        tone: "ok",
        text: `Test delivered to ${agent}${res.status ? ` (HTTP ${res.status})` : ""}.`,
      });
      onRefresh();
    } catch (err) {
      setHookStatus({ tone: "error", text: `${agent}: ${errorText(err)}` });
      onRefresh();
    } finally {
      setTestingAgent(null);
    }
  }

  async function handleRemoveHook(agent: string) {
    if (removingAgent) return;
    setRemovingAgent(agent);
    setHookStatus(null);
    try {
      await deleteAgentHook(agent);
      if (editingAgent?.toLowerCase() === agent.toLowerCase()) {
        setHookFormOpen(false);
        setEditingAgent(null);
      }
      setHookStatus({ tone: "ok", text: `Removed the web hook for ${agent}.` });
      onRefresh();
    } catch (err) {
      setHookStatus({ tone: "error", text: errorText(err) });
    } finally {
      setRemovingAgent(null);
    }
  }

  return (
    <div className="mt-5 flex flex-col gap-4">
      <p className={settingNote}>
        For agents that run outside T3, such as Grok Bot. Board calls the agent's address when there is something for it.
      </p>
      {hooks.length > 0 && (
        <ul>
          {hooks.map((h) => {
            const worked = !h.lastError && h.lastStatus !== null && h.lastStatus >= 200 && h.lastStatus < 300;
            const last = h.lastError ? "Last delivery failed" : worked ? `Last delivery HTTP ${h.lastStatus}` : "Not tested yet";
            return (
              <li key={h.agent} className={cn(settingLine, "py-3")}>
                <p className="truncate text-[15px] leading-5 font-medium text-foreground" title={h.agent}>
                  {h.agent}
                </p>
                <p className={cn(settingNote, "mt-0.5 truncate")} title={h.url}>
                  {hostOf(h.url)}
                </p>
                <p className={cn(settingNote, "mt-0.5", h.lastError && "text-destructive")}>
                  {last}
                  {h.hasSecret && ", signed"}
                  {h.lastError && `: ${h.lastError}`}
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`Test ${h.agent}`}
                    data-pending={testingAgent === h.agent || undefined}
                    disabled={testingAgent === h.agent}
                    onClick={() => void handleTestHook(h.agent)}
                  >
                    <span data-show="idle">Test</span>
                    <span data-show="pending">Testing…</span>
                  </Button>
                  <Button variant="outline" size="sm" aria-label={`Edit ${h.agent}`} onClick={() => openEditHook(h)}>
                    Edit
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`Remove ${h.agent}`}
                    disabled={removingAgent === h.agent}
                    onClick={() => void handleRemoveHook(h.agent)}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {hookFormOpen && (
        <form
          className="flex flex-col gap-4 border-t-(length:--border-hairline) pt-4"
          onSubmit={(e) => void handleSaveHook(e)}
        >
          <Field>
            <FieldLabel>Agent name</FieldLabel>
            <Input
              placeholder="ops-agent"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="next"
              value={hookAgent}
              disabled={Boolean(editingAgent)}
              onChange={(e) => setHookAgent(e.target.value)}
              required
            />
          </Field>
          <Field>
            <FieldLabel>Its address</FieldLabel>
            <Input
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="next"
              placeholder="https://…"
              value={hookUrl}
              onChange={(e) => setHookUrl(e.target.value)}
              required
            />
          </Field>
          <Field>
            <FieldLabel>Signing secret (optional)</FieldLabel>
            <Input
              type="password"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="done"
              placeholder={editingAgent ? "Leave blank to keep saved secret" : "whsec_…"}
              value={hookSecret}
              onChange={(e) => setHookSecret(e.target.value)}
            />
            <FieldDescription>
              Signs requests with Standard Webhooks (<code>whsec_</code>), compatible with Grok Bot Webhook triggers.
            </FieldDescription>
          </Field>
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setHookFormOpen(false);
                setEditingAgent(null);
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              data-pending={hookBusy || undefined}
              disabled={hookBusy || !hookAgent.trim() || !hookUrl.trim()}
            >
              <span data-show="idle">{editingAgent ? "Update" : "Save web hook"}</span>
              <span data-show="pending">Saving…</span>
            </Button>
          </div>
        </form>
      )}

      {hookStatus && (
        <p
          className={cn(
            settingNote,
            hookStatus.tone === "error" && "text-destructive"
          )}
          role="status"
        >
          {hookStatus.text}
        </p>
      )}
      {!hookFormOpen && (
        <Button variant="outline" size="sm" className="self-start" onClick={openNewHook}>
          Add a web hook
        </Button>
      )}
    </div>
  );
}
