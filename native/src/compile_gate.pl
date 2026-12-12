# Embedded in Edwin and passed literally to system Perl with -f (no sitecustomize)
# and an empty environment. Use only core builtins; even implicit require is denied.
BEGIN { @INC = () }
my ($max_record, $max_command, $ready, $go) = @ARGV;

sub take_bytes {
    my ($fd, $length) = @_;
    my $buf = '';
    while (length($buf) < $length) {
        sysread($fd, $buf, $length - length($buf), length($buf)) or exit 125;
    }
    return $buf;
}
sub at_eof {
    my ($fd) = @_;
    my $n = sysread($fd, my $extra, 1);
    return defined($n) && !$n;
}

open(my $wire, '+<&', 2) or exit 125;
defined(getpeername($wire)) or exit 125;
my $len = unpack('N', take_bytes($wire, 4));
$len && $len <= $max_record or exit 125;
my $record = take_bytes($wire, $len);
at_eof($wire) or exit 125;
$record =~ m{\A([^\0]*/sh)\0([^\0]+)\0}gc or exit 125;
my ($shell, $command) = ($1, $2);
length($command) <= $max_command or exit 125;
my %env;
while (pos($record) < length($record)) {
    $record =~ /\G([^\0=]+)=([^\0]*)\0/gc or exit 125;
    $env{$1} = $2;
}

open(STDERR, '>&', \*STDOUT) or exit 125;
syswrite($wire, $ready) == length($ready) or exit 125;
close($wire) or exit 125;
take_bytes(\*STDIN, length($go)) eq $go && at_eof(\*STDIN) or exit 125;

%ENV = %env;
exec { $shell } 'sh', '-c', $command;
my $code = $! == 2 ? 127 : 126; # ENOENT on Darwin; $!{ENOENT} would load Errno.pm
print STDERR "edwin: cannot run sh: $!\n";
exit $code;
