# DZ23 encrypted off-host backup and restore proof

Date: 2026-09-04 UTC

## Scope

The already validated immutable backup `20260904T034037Z` was copied out of
the production host and restored from that recovered copy. Production data,
containers, networks and volumes were not modified.

## Encryption and custody

- Payload encryption: AES-256-CBC, PBKDF2, 200,000 iterations.
- Random payload passphrase wrapping: RSA-OAEP with SHA-256.
- Only the public half of the existing operator SSH key was sent to the
  production host. The private key remained on the operator computer.
- Off-host destination:
  `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFSITE_BACKUPS\dz23-20260904T034037Z-encrypted.tar.gz`
- Size: 164,143,820 bytes.
- SHA-256:
  `232E9E171F5F8EDBA9548041C7E919D513D986F5B578D357F22CA370B12ABC76`.
- The local/off-host hash matched the server staging hash exactly.

## Recovery verification

The downloaded copy, rather than the original backup directory, was used for
the verification:

1. outer bundle extracted;
2. every outer checksum verified;
3. random passphrase unwrapped with RSA-OAEP/SHA-256;
4. payload decrypted with AES-256/PBKDF2;
5. every original inner checksum verified;
6. all four gzip streams passed integrity checking;
7. the recovered DZ23 dump and required roles were transferred into a
   one-use restore envelope;
8. PostgreSQL 18 started in a container with no network, no published port and
   tmpfs-only database storage;
9. required roles were recreated from the backed-up role manifest;
10. the recovered dump was restored and queried.

Result:

- public tables: 168;
- schema migrations: 172;
- invalid constraints: 0;
- temporary database container: removed;
- temporary plaintext dump/passphrase/private-key copy: removed;
- production database: untouched.

## Failed-safe iterations

The first restore envelope used PostgreSQL 18's legacy data mount path and the
container rejected it. The second reached `pg_restore` but correctly failed
because the policy role `dz23_migrator` had not yet been restored. Neither
failure was counted as proof. The procedure was corrected to mount
`/var/lib/postgresql` and apply `dz23-required-roles.sql` before the database
restore; only that third run produced the successful evidence above.

## Residual limitation

This proves that one encrypted copy exists outside the production server and
can restore the DZ23 database. It does not yet prove an unattended recurring
off-host replication policy, retention lifecycle, independent key escrow or a
second geographic cloud region. No OCI Object Storage, S3, rclone or restic
destination was configured on the server at inspection time. Automating that
control requires an approved remote storage destination and credentials.
