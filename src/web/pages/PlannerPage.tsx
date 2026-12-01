import { useState } from 'react';
import { PowerCalculator, type PlanInputs } from '../components/planner';
import { Card } from '../components/ui';

export function PlannerPage() {
  const [plan, setPlan] = useState<PlanInputs>({
    kind: 'proportion',
    baseline: 0.05,
    stdDev: null,
    dailyUsers: 2000,
    coverage: 1,
    variants: 2,
    alpha: 0.05,
    power: 0.8,
    mde: 0.1,
    sequential: true,
    minDays: 7,
  });
  return (
    <div className="page">
      <div className="page-header">
        <div className="titles">
          <h1>Sample size planner</h1>
          <p className="muted">How many users and days does a test need to detect the effect you care about? Answer this before you start, not after.</p>
        </div>
      </div>
      <Card>
        <PowerCalculator value={plan} onChange={setPlan} />
      </Card>
      <div className="grid-3">
        <Card title="Minimum detectable effect">
          <p className="muted">
            The smallest relative change worth detecting. Halving the MDE roughly quadruples the sample size, so pick the smallest effect that would change your decision, not the
            effect you hope for.
          </p>
        </Card>
        <Card title="Significance and power">
          <p className="muted">
            α is the false-positive rate you accept when there is no effect (usually 5%). Power is the chance of detecting a true effect of MDE size (usually 80%). Underpowered tests
            mostly produce noise and exaggerated winners.
          </p>
        </Card>
        <Card title="Sequential vs fixed horizon">
          <p className="muted">
            In 4,000 simulated A/A tests, checking a fixed-horizon test 20 times and stopping at the first p &lt; 0.05 produced false positives 25% of the time instead of 5%.
            Sequential testing with the same 20 looks stayed at 1%, at the cost of a larger maximum sample.
          </p>
        </Card>
      </div>
    </div>
  );
}
