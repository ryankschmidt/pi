// Temporary repair for the 1.9.1 host only. Pi 1.10.0's published Codex catalog confirms this exact capability.
// Remove with that host. An explicit false is a policy choice and must never be overridden.
import type { Api, Model, OpenAIResponsesCompat } from '@earendil-works/pi-ai';

export function restoreAstraUpdates<A extends Api>(model:Model<A>|undefined):Model<A>|undefined {
 if(model?.provider!=='openai-codex'||model.api!=='openai-codex-responses'||model.id!=='gpt-6.3-astra') return model;
 const compat=model.compat as OpenAIResponsesCompat|undefined;
 if(compat?.supportsMidConvoSystemMessages!==undefined) return model;
 return {...model,compat:{...compat,supportsMidConvoSystemMessages:true} as Model<A>['compat']};
}
