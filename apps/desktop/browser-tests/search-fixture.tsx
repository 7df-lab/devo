import React, { useState } from "react"
import {
 SearchableListPopover, SearchableListPopoverTrigger, SearchableListPopoverContent,
 SearchableListPopoverSearch, SearchableListPopoverList, SearchableListPopoverItem,
 SearchableListPopoverEmpty, useSearchableListPopoverSearch,
} from "@devo/ui/components/searchable-list-popover"
import { ModelPickerList } from "../src/renderer/components/chat/model-picker-list"
import { buildPickerModels } from "../src/renderer/components/chat/model-picker-data"

const setupModels = buildPickerModels(null, {
 providers: [
  {id: "ollama", name: "Ollama", enabled: true, wireApis: [], models: {coder: {name: "Local coder"}}},
  {id: "constructor", name: "Private", enabled: true, wireApis: [], models: {coder: {name: "Private coder"}}},
 ],
 connectedIds: new Set(["constructor"]),
 templateIds: new Set(["ollama"]),
 connectionModels: {},
})

function BranchResults({ select }: { select: (value: string) => void }) {
 const search = useSearchableListPopoverSearch()
 const rows = ["alpha", "beta"].filter(name => name.includes(search))
 return <SearchableListPopoverList>{rows.length ? rows.map(name =>
  <SearchableListPopoverItem key={name} onSelect={() => select(name)}>{name}</SearchableListPopoverItem>
 ) : <SearchableListPopoverEmpty />}</SearchableListPopoverList>
}
export function SearchFixture() {
 const [open, setOpen] = useState(false)
 const [selected, setSelected] = useState("")
 const modelMode = new URLSearchParams(location.search).get("picker") === "model"
 const providers = new URLSearchParams(location.search).has("providers")
 const select = (value: string) => { setSelected(value); setOpen(false) }
 const models = providers ? [
  ["deepseek", "DeepSeek", "deepseek-v4-flash", "DeepSeek V4 Flash"],
  ["openai-codex", "ChatGPT", "gpt-6-luna", "GPT Luna"],
  ["work", "Team gateway", "gpt-6-luna", "GPT Luna"],
  ["other", "Team gateway", "org/" + "long-id-".repeat(16), "A very long model name ".repeat(8)],
 ].map(([providerID, providerName, modelID, displayName]) => ({
  value: `${providerID}/${modelID}`, providerID, providerName, modelID, displayName,
  selection: {providerID:"session", modelID:`${providerID}/${modelID}`}, ready:true,
 })).concat(setupModels) : ["alpha", "beta"].map(name => ({value: `local/${name}`, selection: {providerID:"local",modelID:name}, providerID:"local",providerName:"Local",modelID:name,displayName:name,ready:true}))
 return <main className="p-4 pt-40">
  <SearchableListPopover open={open} onOpenChange={setOpen}>
   <SearchableListPopoverTrigger>Choose {modelMode ? "model" : "branch"}</SearchableListPopoverTrigger>
   <SearchableListPopoverContent side="bottom" align="start" width={providers ? "w-[min(360px,calc(100vw-24px))]" : undefined}>
    {modelMode ? <ModelPickerList open={open} models={models} activeValue={providers ? "openai-codex/gpt-6-luna" : null} loading={false} error={null}
      onRetry={() => {}} onRefresh={providers ? () => {} : undefined} onSelect={model => select(providers ? model.value : model.modelID)} onManageProviders={() => select("management")} /> : <>
      <SearchableListPopoverSearch placeholder="Search branches..." />
      <BranchResults select={select} />
    </>}
   </SearchableListPopoverContent>
  </SearchableListPopover>
  <button type="button">Outside</button>
  <output aria-label="Selection">{selected}</output>
 </main>
}
