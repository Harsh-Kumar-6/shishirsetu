import { useState, type FormEvent } from 'react';
import { signIn } from '../lib/auth';
import { BedStrip, Btn, ErrorLine, Wordmark } from '../components/ui';

const DEMO: { username: string; role: string; where: string }[] = [
  { username: 'control', role: 'District control room', where: 'whole district' },
  { username: 'doctor.a', role: 'Referring doctor', where: 'Civil Hospital A' },
  { username: 'desk.c', role: 'Hospital desk', where: 'District Hospital C' },
  { username: 'desk.d', role: 'Hospital desk', where: 'Civil Hospital D' },
  { username: 'crew.01', role: 'Ambulance crew', where: 'crew.01 … crew.10' },
];

export function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(username, password);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-dvh md:grid-cols-[1.1fr_1fr]">
      {/* Left: what this is, in one picture: a ward with its last bed held for an incoming child. */}
      <div className="flex flex-col justify-between bg-paper p-8 text-ink md:p-12" data-theme="night">
        <div>
          <Wordmark size="lg" />
          <p className="mt-2 text-sm text-ink-3">North district · winter surge coordination</p>
        </div>
        <div className="my-12 max-w-md">
          <p className="label mb-3">PICU · District Hospital C · 02:14</p>
          <BedStrip large cap={{ ward: 'PICU', total: 4, occupied: 2, held: 1, available: 1, ver: 1, updatedAt: '' }} />
          <p className="mt-6 font-cond text-3xl font-semibold leading-tight text-ink md:text-4xl">
            One referral.
            <br />
            One bed held.
            <br />
            <span className="text-ink-3">No phone calls.</span>
          </p>
        </div>
        <p className="max-w-sm text-xs leading-relaxed text-ink-3">
          Live beds, specialists, ventilators and oxygen across the district. A referral holds a bed atomically
          before the ambulance leaves, so it is still there on arrival.
        </p>
      </div>

      <div className="flex items-center justify-center p-6 md:p-12">
        <div className="w-full max-w-sm">
          <form onSubmit={submit} className="space-y-4">
            <h1 className="font-cond text-2xl font-semibold">Sign in</h1>
            <label className="block">
              <span className="label mb-1 block">Username</span>
              <input className="w-full" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
            </label>
            <label className="block">
              <span className="label mb-1 block">Password</span>
              <input className="w-full" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            </label>
            <ErrorLine>{error}</ErrorLine>
            <Btn type="submit" busy={busy} className="w-full">Sign in</Btn>
          </form>

          <div className="mt-10">
            <p className="label mb-2">Demo accounts</p>
            <table className="w-full text-[13px]">
              <tbody>
                {DEMO.map((d) => (
                  <tr key={d.username} className="border-t border-rule">
                    <td className="py-2">
                      <button type="button" className="num text-action hover:underline" onClick={() => setUsername(d.username)}>
                        {d.username}
                      </button>
                    </td>
                    <td className="py-2 text-ink-2">{d.role}</td>
                    <td className="py-2 text-right text-ink-3">{d.where}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-2 text-xs text-ink-3">
              Each ambulance has its own crew login (crew.01 … crew.10). A transfer goes to the nearest free unit: its number is
              shown on the referral. The demo password is shared separately with judges.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
