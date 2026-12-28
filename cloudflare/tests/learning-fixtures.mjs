import { policy } from "../src/learning-policy.js";

export const responseBody = text => ({ status: "completed", output: [{ type: "message", role: "assistant",
  phase: "final_answer", status: "completed", content: [{ type: "output_text", text }] }] });
export function decisionBody(choice, probability = 0.96) {
  return { answers: [{ type: "choice", name: policy.intent.name, choice, confidence: probability,
    probabilities: Object.keys(policy.intent.options).map(value => ({ value, probability: value === choice ? probability : (1 - probability) / 2 })) }] };
}
