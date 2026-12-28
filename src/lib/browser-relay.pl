# Runs inside the container, which has no network. Starts the browser and carries
# its control line and its web traffic over this process's own input and output.
# A frame is a type (D data, C close, A taken), a line number and a length. Line 0
# is the control line; every other one is a connection the browser made to its proxy.
use strict;
use IO::Select;
use IO::Socket::INET;
use POSIX ();

use constant { CHUNK => 65536, WINDOW => 262144, FULL => 4194304 };
$^F = 255;
$SIG{PIPE} = 'IGNORE';

# The browser's proxy, on a free port that takes the place of the word PORT in its command.
my $door = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => 0, Listen => 128) or die;
s/\bPORT\b/$door->sockport()/e for @ARGV;

pipe(my $theirs_in, my $control_out) or die;
pipe(my $control_in, my $theirs_out) or die;
my $browser = fork();
if (!$browser) {
  POSIX::dup2(fileno($theirs_in), 20); POSIX::dup2(fileno($theirs_out), 21);
  POSIX::dup2(20, 3); POSIX::dup2(21, 4);
  open(STDIN, '<', '/dev/null'); open(STDOUT, '>', '/dev/null'); open(STDERR, '>', '/dev/null');
  POSIX::close($_) for 5 .. 21;
  exec(@ARGV) or POSIX::_exit(127);
}
close($theirs_in); close($theirs_out);

binmode($_) for (\*STDIN, \*STDOUT, $control_in, $control_out);
$_->blocking(0) for (\*STDIN, \*STDOUT, $control_in, $control_out, $door);

my ($in, $out, $last) = ('', '', 0);
# number -> { r, w, buf: still to write, unread: sent and not yet taken, done }
my %lines = (0 => { r => $control_in, w => $control_out, buf => '', unread => 0 });

sub frame { my ($type, $n, $data) = @_; $out .= pack('aNN', $type, $n, length $data) . $data; }
sub drop { my ($n) = @_; my $l = delete $lines{$n} or return; close($l->{r}); }

while (1) {
  my ($r, $w) = (IO::Select->new(\*STDIN), IO::Select->new());
  $w->add(\*STDOUT) if length $out;
  my %of;
  if (length($out) < FULL) {
    $r->add($door) if keys %lines < 400;
    for my $n (keys %lines) { my $l = $lines{$n}; if (!$l->{done} && ($n == 0 || $l->{unread} < WINDOW)) { $r->add($l->{r}); $of{fileno $l->{r}} = $n; } }
  }
  my %to;
  for my $n (keys %lines) { my $l = $lines{$n}; if (length $l->{buf}) { $w->add($l->{w}); $to{fileno $l->{w}} = $n; } }
  my ($can_read, $can_write) = IO::Select->select($r, $w, undef, 30);

  for my $h (@{ $can_write || [] }) {
    if (fileno($h) == fileno(STDOUT)) { my $k = syswrite(STDOUT, $out, 1048576); if ($k) { substr($out, 0, $k, ''); } elsif (!$!{EAGAIN}) { last_words(); } next; }
    my $n = $to{fileno $h}; my $l = defined $n && $lines{$n} or next;
    my $k = syswrite($h, $l->{buf}, 1048576);
    if ($k) { substr($l->{buf}, 0, $k, ''); $out .= pack('aNN', 'A', $n, $k) if $n; drop($n) if $l->{done} && !length $l->{buf}; }
    elsif (!$!{EAGAIN}) { last_words() if !$n; frame('C', $n, ''); drop($n); }
  }
  for my $h (@{ $can_read || [] }) {
    if (fileno($h) == fileno(STDIN)) {
      my $k = sysread(STDIN, $in, 1048576, length $in);
      last_words() if defined $k ? !$k : !$!{EAGAIN};
      while (length($in) >= 9) {
        my ($type, $n, $size) = unpack('aNN', $in);
        if ($type eq 'A') { substr($in, 0, 9, ''); $lines{$n}{unread} -= $size if $lines{$n}; next; }
        last if length($in) < 9 + $size;
        my $data = substr($in, 9, $size); substr($in, 0, 9 + $size, '');
        my $l = $lines{$n} or next;
        if ($type eq 'D') { $l->{buf} .= $data; }
        elsif ($type eq 'C') { $l->{done} = 1; drop($n) if !length $l->{buf}; }
      }
    } elsif (fileno($h) == fileno($door)) {
      my $c = $door->accept or next; $c->blocking(0); binmode($c);
      $lines{++$last} = { r => $c, w => $c, buf => '', unread => 0 };
    } else {
      my $n = $of{fileno $h}; my $l = defined $n && $lines{$n} or next;
      my $k = sysread($h, my $data, CHUNK);
      if ($k) { frame('D', $n, $data); $l->{unread} += $k if $n; }
      elsif (defined $k || !$!{EAGAIN}) { last_words() if !$n; frame('C', $n, ''); drop($n); }
    }
  }
}
sub last_words { kill('KILL', $browser); POSIX::_exit(0); }
