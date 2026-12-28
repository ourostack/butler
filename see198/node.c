// Starts the real node under the name it was called by, trusting the stand-in Telegram's certificate.
#include <stdlib.h>
#include <unistd.h>
int main(int argc, char **argv) { setenv("NODE_EXTRA_CA_CERTS", "/srv/tls/cert.pem", 1); execv("/usr/local/lib/see-node/bin/node", argv); return 127; }
