import { createSessionRuntime } from './session-runtime.js';
import { frameTransfers } from './view-snapshot.js';

const dispatch = createSessionRuntime();
self.onmessage = ({ data: { id, command } }) => {
  try {
    const result = dispatch(command);
    self.postMessage({ id, result }, frameTransfers(result.frame));
  } catch (error) {
    self.postMessage({ id, error: error?.message || String(error) });
  }
};
