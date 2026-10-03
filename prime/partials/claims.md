`claim` returns a `token`. A claim expires 30 minutes after the last call carrying it;
`ready`, `claim`, `release`, and every write take it and renew all its claims.
