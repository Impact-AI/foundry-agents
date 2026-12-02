import { cosmosDatabase, setCosmosDatabase } from "@platform/cosmos";

/**
 * Every patch of the threads container shown to `hook` before it is
 * applied: a hook that throws refuses it, one that waits holds it. Answers
 * the call that puts the real database back.
 */
export function beforeThreadPatch(
	hook: (args: unknown[]) => unknown,
): () => void {
	const real = cosmosDatabase();
	setCosmosDatabase({
		verify: (d) => real.verify(d),
		container: (name) =>
			new Proxy(real.container(name), {
				get(target, field) {
					const value = Reflect.get(target, field, target);
					if (field !== "patch" || name !== "threads")
						return typeof value === "function" ? value.bind(target) : value;
					return async (...args: Parameters<typeof value>) => {
						await hook(args);
						return value.apply(target, args);
					};
				},
			}),
	});
	return () => setCosmosDatabase(real);
}
