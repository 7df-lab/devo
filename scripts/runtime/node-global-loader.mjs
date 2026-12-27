import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

function isBarePackageSpecifier(specifier) {
	return !specifier.startsWith(".")
		&& !specifier.startsWith("/")
		&& !specifier.startsWith("#")
		&& !/^[A-Za-z][A-Za-z\d+.-]*:/.test(specifier);
}

export async function resolve(specifier, context, nextResolve) {
	try {
		return await nextResolve(specifier, context);
	} catch (error) {
		if (error.code !== "ERR_MODULE_NOT_FOUND" || !isBarePackageSpecifier(specifier)) {
			throw error;
		}

		const modulesRoot = process.env.DEVO_NODE_MODULES;
		if (!modulesRoot) throw error;
		const parent = pathToFileURL(join(dirname(modulesRoot), "__devo_global_resolver__.mjs")).href;
		return nextResolve(specifier, { ...context, parentURL: parent });
	}
}
