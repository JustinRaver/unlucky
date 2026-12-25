// Runs the search beside the page, so that typing never waits for it.
import { analyse, applyPatch, InputError } from './unlucky.js';

onmessage = ({ data: { yaml, options, patch } }) => {
  try {
    if (patch !== undefined) postMessage({ yaml: applyPatch(yaml, patch) });
    else postMessage(analyse(yaml, options));
  } catch (error) {
    postMessage({
      problem: error instanceof InputError ? 'input' : 'bug',
      text: String(error?.message ?? error),
    });
  }
};
