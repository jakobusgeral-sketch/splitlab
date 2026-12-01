/** IIFE entry: exposes `window.Splitlab` for <script> tag usage. */
import { SplitlabClient, SplitlabUser, anonymousId } from './index';

const Splitlab = { SplitlabClient, SplitlabUser, anonymousId, Client: SplitlabClient };
(globalThis as unknown as { Splitlab: typeof Splitlab }).Splitlab = Splitlab;
export default Splitlab;
