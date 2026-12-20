# Durga workshop

The place where Durga's agents build and where their work is checked. Durga is an entry for Codegeist 2026.

- A **build** job and a **verify** job are separate runs. Verify starts from a clean clone, so a builder can't touch its own proof.
- [Praman](https://github.com/ifelse-codes/praman) gives the verdict: passed, failed or not proven. Not proven never ships.
- No long-lived keys are stored here. Logs are public, so customer text, prompts and tokens are never printed.

Status: in progress. `self-test` is the only workflow so far.
