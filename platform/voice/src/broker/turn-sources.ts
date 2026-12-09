import {
	type DocumentSource,
	namedSources,
	uniqueSources,
} from "@platform/agent";

/**
 * The documents a live turn's answers drew on, decided as a typed turn's
 * are: against everything the voice has said in answer since the person
 * last spoke, not one response's words alone. A voice goes on after a
 * control is answered, so one turn's answer can be several responses: a
 * line that names one document while it opens it, then the reply that
 * names the rest. Each document is sent once a turn, under the first
 * answer whose words, with those before it, name it.
 */
export class TurnSources {
	private retrieved: DocumentSource[] = [];
	private said = "";
	private readonly sent = new Set<string>();

	/** The person spoke or typed: what was retrieved and said before answered the turn before. */
	begin(): void {
		this.retrieved = [];
		this.said = "";
		this.sent.clear();
	}

	/** What a call of the backend's handed the model. */
	add(sources: readonly DocumentSource[]): void {
		this.retrieved = uniqueSources(this.retrieved, sources);
	}

	/** The documents to send under an answer just spoken: the ones the turn's words so far name, or all when they name none, less those already sent. */
	after(answer: string): DocumentSource[] {
		this.said = `${this.said} ${answer}`;
		const sources = namedSources(this.said, this.retrieved).filter(
			(source) => !this.sent.has(source.id),
		);
		for (const source of sources) this.sent.add(source.id);
		return sources;
	}
}
