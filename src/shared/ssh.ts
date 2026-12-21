export const hortusProxyCommand = (caFile: string | null) => `hortus relay ssh ${caFile ? `--ca ${caFile} ` : ""}%h`
export const opensslProxyCommand = (caFile: string | null) =>
  `openssl s_client -quiet -connect %h:443 -servername %h -alpn hortus-ssh/1 -verify_return_error -verify_hostname %h${caFile ? ` -CAfile ${caFile}` : ""}`
