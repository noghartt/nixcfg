# Addresses a plan (`tofu show -json`) would delete among the protected data-store types, minus
# the stack's `allowDestroy`. Input: the plan; `$meta[0]`: the stack's meta.json.
($meta[0].protectedTypes) as $types
| ($meta[0].allowDestroy) as $allow
| .resource_changes[]?
| select(any(.change.actions[]; . == "delete"))
| select(.type as $t | any($types[]; . == $t))
| select(.address as $a | any($allow[]; . == $a) | not)
| .address
